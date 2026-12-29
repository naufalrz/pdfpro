// ============================================================================
// EDITOR PDF — mengubah isi halaman itu sendiri, bukan menempelkan tambalan di atasnya.
//
// Cara kerja:
//  1. interpretPage() membaca aliran isi halaman dan mencatat, untuk setiap huruf, gambar, dan garis: di operator mana
//     ia digambar, di mana letaknya, dan keadaan grafis saat itu.
//  2. buildParagraphs() menyusun huruf-huruf itu menjadi paragraf seperti yang dilihat pengguna.
//  3. Suntingan menjadi potongan kecil pada aliran isi: huruf lama dicabut menurut identitasnya (bukan menurut area,
//     sehingga tetangga yang menempel tetap utuh) dan teks baru disisipkan di tempat yang sama dalam urutan baca.
//
// Koordinat kerja: ruang tampilan MuPDF (titik, y ke bawah), sudah termasuk rotasi, CropBox, dan UserUnit.
// ============================================================================
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const core = require('./pdf-core');
const fontCatalog = require('./font-catalog');
const scanText = require('./pdf-scan-text');
const { skipEmptyMatch } = require('./pdf-text-layer');

const { getMuPDF, destroyQuietly, clamp, finiteOr, normOr, hexToRgb01, rgb01ToHex, SCAN_PATCH_KEY } = core;

// ============================================================================
// 1. MATRIKS & ANGKA
// ============================================================================
const IDENTITY = [1, 0, 0, 1, 0, 0];
/** a lalu b (konvensi PDF: titik baris × a × b). */
const mul = (a, b) => [
  a[0] * b[0] + a[1] * b[2],
  a[0] * b[1] + a[1] * b[3],
  a[2] * b[0] + a[3] * b[2],
  a[2] * b[1] + a[3] * b[3],
  a[4] * b[0] + a[5] * b[2] + b[4],
  a[4] * b[1] + a[5] * b[3] + b[5],
];
const invert = (m) => {
  const det = m[0] * m[3] - m[1] * m[2];
  if (!Number.isFinite(det) || Math.abs(det) < 1e-14) return null;
  return [m[3] / det, -m[1] / det, -m[2] / det, m[0] / det, (m[2] * m[5] - m[3] * m[4]) / det, (m[1] * m[4] - m[0] * m[5]) / det];
};
const apply = (m, x, y) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
const boundsOf = (pts) => {
  let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const [x, y] of pts) {
    if (x < x0) x0 = x;
    if (x > x1) x1 = x;
    if (y < y0) y0 = y;
    if (y > y1) y1 = y;
  }
  return [x0, y0, x1, y1];
};
const quadOf = (m, x0, y0, x1, y1) => [apply(m, x0, y0), apply(m, x1, y0), apply(m, x1, y1), apply(m, x0, y1)];
const intersect = (a, b) => [Math.max(a[0], b[0]), Math.max(a[1], b[1]), Math.min(a[2], b[2]), Math.min(a[3], b[3])];
const contains = (outer, inner, tol = 0.75) =>
  inner[0] >= outer[0] - tol && inner[1] >= outer[1] - tol && inner[2] <= outer[2] + tol && inner[3] <= outer[3] + tol;

/** Angka PDF tanpa notasi eksponen; cukup teliti untuk matriks berskala kecil (mis. 0,06 dari pencetak). */
const fmt = (n) => {
  if (!Number.isFinite(n)) return '0';
  const a = Math.abs(n);
  const s = n.toFixed(a >= 100 ? 3 : a >= 0.01 ? 5 : 10);
  return s.includes('.') ? s.replace(/\.?0+$/, '').replace(/^-0$/, '0') : s;
};
const fmtM = (m) => m.map(fmt).join(' ');
const round = (v, p = 1e5) => Math.round(v * p) / p;

// ============================================================================
// 2. PEMBACA ALIRAN ISI
// ============================================================================
const WS = new Uint8Array(256);
const DELIM = new Uint8Array(256);
for (const c of [0, 9, 10, 12, 13, 32]) WS[c] = 1;
for (const c of '()<>[]{}/%') DELIM[c.charCodeAt(0)] = 1;
const hexVal = (c) => (c >= 48 && c <= 57 ? c - 48 : c >= 65 && c <= 70 ? c - 55 : c >= 97 && c <= 102 ? c - 87 : -1);

class Name {
  constructor(n) {
    this.n = n;
  }
}
class Str {
  constructor(b) {
    this.b = b;
  }
}
class Op {
  constructor(o) {
    this.o = o;
  }
}
const END = { end: true };
const CLOSE_ARRAY = { close: ']' };
const CLOSE_DICT = { close: '>>' };

class Lexer {
  constructor(bytes) {
    this.b = bytes;
    this.p = 0;
  }

  skip() {
    const { b } = this;
    const n = b.length;
    while (this.p < n) {
      const c = b[this.p];
      if (WS[c]) this.p++;
      else if (c === 37) while (this.p < n && b[this.p] !== 10 && b[this.p] !== 13) this.p++;
      else break;
    }
  }

  next() {
    this.skip();
    const { b } = this;
    const n = b.length;
    if (this.p >= n) return END;
    const c = b[this.p];
    if ((c >= 48 && c <= 57) || c === 45 || c === 43 || c === 46) return this.number();
    if (c === 47) return this.name();
    if (c === 40) return this.literal();
    if (c === 91) {
      this.p++;
      const out = [];
      for (;;) {
        const t = this.next();
        if (t === END || t === CLOSE_ARRAY) return out;
        if (t !== CLOSE_DICT && !(t instanceof Op)) out.push(t);
        else if (t instanceof Op && /^(true|false|null)$/.test(t.o)) out.push(t);
      }
    }
    if (c === 93) {
      this.p++;
      return CLOSE_ARRAY;
    }
    if (c === 60) {
      if (b[this.p + 1] === 60) {
        this.p += 2;
        return this.dict();
      }
      return this.hex();
    }
    if (c === 62) {
      this.p += b[this.p + 1] === 62 ? 2 : 1;
      return CLOSE_DICT;
    }
    if (DELIM[c]) {
      this.p++;
      return this.next();
    }
    const s = this.p;
    while (this.p < n && !WS[b[this.p]] && !DELIM[b[this.p]]) this.p++;
    let o = '';
    for (let i = s; i < this.p && i < s + 40; i++) o += String.fromCharCode(b[i]);
    return new Op(o);
  }

  number() {
    const { b } = this;
    const n = b.length;
    let sign = 1;
    let v = 0;
    let frac = 0;
    let digits = 0;
    const s = this.p;
    while (this.p < n) {
      const c = b[this.p];
      if (c >= 48 && c <= 57) {
        digits++;
        if (frac) {
          v += (c - 48) * frac;
          frac /= 10;
        } else v = v * 10 + c - 48;
      } else if (c === 46 && !frac) frac = 0.1;
      else if (c === 45) {
        if (this.p === s) sign = -1;
        else if (digits) {
          // "12-34": MuPDF dan Acrobat mengabaikan sisanya
          while (this.p < n && !WS[b[this.p]] && !DELIM[b[this.p]]) this.p++;
          break;
        }
      } else if (c !== 43) break;
      this.p++;
    }
    if (this.p === s) this.p++;
    return sign * v;
  }

  name() {
    const { b } = this;
    const n = b.length;
    this.p++;
    let s = '';
    while (this.p < n && !WS[b[this.p]] && !DELIM[b[this.p]]) {
      let c = b[this.p++];
      if (c === 35 && hexVal(b[this.p]) >= 0 && hexVal(b[this.p + 1]) >= 0) {
        c = hexVal(b[this.p]) * 16 + hexVal(b[this.p + 1]);
        this.p += 2;
      }
      s += String.fromCharCode(c);
    }
    return new Name(/[^\x00-\x7f]/.test(s) ? Buffer.from(s, 'latin1').toString('utf8') : s);
  }

  literal() {
    const { b } = this;
    const n = b.length;
    const out = [];
    let depth = 1;
    this.p++;
    while (this.p < n) {
      let c = b[this.p++];
      if (c === 92) {
        c = b[this.p++];
        if (c >= 48 && c <= 55) {
          let v = c - 48;
          for (let k = 0; k < 2 && b[this.p] >= 48 && b[this.p] <= 55; k++) v = v * 8 + b[this.p++] - 48;
          out.push(v & 255);
        } else if (c === 13) {
          if (b[this.p] === 10) this.p++;
        } else if (c !== 10) out.push({ 110: 10, 114: 13, 116: 9, 98: 8, 102: 12 }[c] ?? c);
        continue;
      }
      if (c === 40) depth++;
      else if (c === 41 && --depth === 0) break;
      out.push(c);
    }
    return new Str(out);
  }

  hex() {
    const { b } = this;
    const n = b.length;
    const out = [];
    let hi = -1;
    this.p++;
    while (this.p < n) {
      const c = b[this.p++];
      if (c === 62) break;
      const v = hexVal(c);
      if (v < 0) continue;
      if (hi < 0) hi = v;
      else {
        out.push(hi * 16 + v);
        hi = -1;
      }
    }
    if (hi >= 0) out.push(hi * 16);
    return new Str(out);
  }

  dict() {
    const out = new Map();
    for (;;) {
      const k = this.next();
      if (k === END || k === CLOSE_DICT) return out;
      if (!(k instanceof Name)) continue;
      const v = this.next();
      if (v === END || v === CLOSE_DICT) return out;
      out.set(k.n, v);
    }
  }

  /** Gambar sebaris: mengembalikan {dict, dataStart, dataEnd}; posisi berakhir setelah EI. */
  inlineImage() {
    const { b } = this;
    const dict = new Map();
    for (;;) {
      const k = this.next();
      if (k === END) return null;
      if (k instanceof Op && k.o === 'ID') break;
      if (!(k instanceof Name)) continue;
      dict.set(INLINE_KEYS[k.n] || k.n, this.next());
    }
    const start = this.p + 1;
    const filter = dict.get('Filter');
    const num = (k) => (typeof dict.get(k) === 'number' ? dict.get(k) : 0);
    let from = start;
    if (num('Length') || num('L')) from = start + (num('Length') || num('L'));
    else if (!filter || (Array.isArray(filter) && !filter.length)) {
      const mask = dict.get('ImageMask')?.o === 'true';
      const cs = dict.get('ColorSpace');
      const comps = cs instanceof Name ? { G: 1, DeviceGray: 1, RGB: 3, DeviceRGB: 3, CMYK: 4, DeviceCMYK: 4 }[cs.n] || 1 : 1;
      from = start + Math.ceil((num('Width') * (mask ? 1 : num('BitsPerComponent') || 8) * comps) / 8) * num('Height');
    }
    for (let i = Math.min(from, b.length); i < b.length - 1; i++) {
      if (b[i] !== 69 || b[i + 1] !== 73) continue;
      if (i > from && !WS[b[i - 1]]) continue;
      if (i + 2 < b.length && !WS[b[i + 2]]) continue;
      let text = true;
      for (let k = i + 2; k < Math.min(b.length, i + 14); k++) if (b[k] > 126 || (b[k] < 32 && !WS[b[k]])) text = false;
      if (!text) continue;
      this.p = i + 2;
      return { dict, dataStart: start, dataEnd: i > start && WS[b[i - 1]] && i > from ? i - 1 : i };
    }
    this.p = b.length;
    return null;
  }
}
const INLINE_KEYS = {
  W: 'Width', H: 'Height', BPC: 'BitsPerComponent', CS: 'ColorSpace', F: 'Filter', DP: 'DecodeParms', IM: 'ImageMask', D: 'Decode', I: 'Interpolate',
};
const INLINE_NAMES = {
  G: 'DeviceGray', RGB: 'DeviceRGB', CMYK: 'DeviceCMYK', I: 'Indexed', AHx: 'ASCIIHexDecode', A85: 'ASCII85Decode', LZW: 'LZWDecode',
  Fl: 'FlateDecode', RL: 'RunLengthDecode', CCF: 'CCITTFaxDecode', DCT: 'DCTDecode',
};

const hexStr = (bytes) => `<${Array.from(bytes, (v) => v.toString(16).padStart(2, '0')).join('')}>`;
const escName = (n) => `/${Array.from(Buffer.from(String(n), 'utf8'), (c) => (c > 32 && c < 127 && !DELIM[c] && c !== 35 ? String.fromCharCode(c) : `#${c.toString(16).padStart(2, '0')}`)).join('')}`;
function serialize(v) {
  if (typeof v === 'number') return fmt(v);
  if (v instanceof Name) return escName(v.n);
  if (v instanceof Str) return hexStr(v.b);
  if (v instanceof Op) return v.o;
  if (Array.isArray(v)) return `[${v.map(serialize).join(' ')}]`;
  if (v instanceof Map) return `<<${[...v].map(([k, x]) => `${escName(k)} ${serialize(x)}`).join(' ')}>>`;
  return 'null';
}

// ============================================================================
// 3. FONT DI DALAM DOKUMEN
// ============================================================================
const isNull = (o) => !o || o.isNull();
const bytesOf = (obj) => {
  const buf = obj.readStream();
  try {
    return buf.asUint8Array().slice();
  } finally {
    destroyQuietly(buf);
  }
};
const toInt = (bytes) => bytes.reduce((a, v) => a * 256 + v, 0);
const utf16 = (bytes) => {
  let s = '';
  for (let i = 0; i + 1 < bytes.length; i += 2) s += String.fromCharCode(bytes[i] * 256 + bytes[i + 1]);
  return s;
};

/** CMap (ToUnicode maupun Encoding tertanam): {spaces, toUnicode:Map(kode→teks), toCid:(kode)→cid}. */
function parseCMap(bytes) {
  const lx = new Lexer(bytes);
  const spaces = [];
  const uni = new Map();
  const cidChars = new Map();
  const cidRanges = [];
  let args = [];
  let partial = false;
  for (;;) {
    const t = lx.next();
    if (t === END) break;
    if (!(t instanceof Op)) {
      args.push(t);
      continue;
    }
    if (t.o === 'endcodespacerange') {
      for (let i = 0; i + 1 < args.length; i += 2) spaces.push({ len: args[i].b?.length || 1, lo: args[i].b || [], hi: args[i + 1].b || [] });
    } else if (t.o === 'endbfchar') {
      for (let i = 0; i + 1 < args.length; i += 2) if (args[i].b && args[i + 1].b) uni.set(toInt(args[i].b), utf16(args[i + 1].b));
    } else if (t.o === 'endbfrange') {
      for (let i = 0; i + 2 < args.length; i += 3) {
        if (!args[i].b || !args[i + 1].b) continue;
        const lo = toInt(args[i].b);
        const hi = Math.min(toInt(args[i + 1].b), lo + 65535);
        const d = args[i + 2];
        for (let c = lo; c <= hi; c++) {
          if (Array.isArray(d)) {
            if (d[c - lo]?.b) uni.set(c, utf16(d[c - lo].b));
          } else if (d.b) {
            const u = utf16(d.b);
            uni.set(c, u.slice(0, -1) + String.fromCharCode((u.charCodeAt(u.length - 1) || 0) + c - lo));
          }
        }
      }
    } else if (t.o === 'endcidchar') {
      for (let i = 0; i + 1 < args.length; i += 2) if (args[i].b) cidChars.set(toInt(args[i].b), args[i + 1]);
    } else if (t.o === 'endcidrange') {
      for (let i = 0; i + 2 < args.length; i += 3) if (args[i].b && args[i + 1].b) cidRanges.push([toInt(args[i].b), toInt(args[i + 1].b), args[i + 2]]);
    } else if (t.o === 'usecmap') partial = true;
    args = [];
  }
  const toCid = (code) => {
    if (cidChars.has(code)) return cidChars.get(code);
    const r = cidRanges.find(([lo, hi]) => code >= lo && code <= hi);
    return r ? r[2] + code - r[0] : 0;
  };
  return { spaces, uni, toCid, partial };
}

const BOLD_RE = /bold|black|heavy|semibold|demi/i;
const ITALIC_RE = /italic|oblique|slant/i;

/** Satu font yang dipakai dokumen: cara memecah untai menjadi kode, lebar tiap kode, dan nama keluarganya. */
class DocFont {
  constructor(doc, obj) {
    this.doc = doc;
    this.obj = obj;
    const name = obj.get('BaseFont');
    const sub = obj.get('Subtype');
    this.subtype = sub.isName() ? sub.asName() : '';
    this.rawName = name.isName() ? name.asName() : '';
    this.cleanName = fontCatalog.stripPdfSubsetPrefix(this.rawName);
    this.type0 = this.subtype === 'Type0';
    this.type3 = this.subtype === 'Type3';
    this.vertical = false;
    this.supported = true;
    this.known = new Map(); // huruf → kode yang terbukti tampil di halaman
    this.codeCache = new Map();
    this.styled = null;
    let desc;
    if (this.type0) {
      const d = obj.get('DescendantFonts');
      this.cid = d.isArray() ? d.get(0) : d;
      const enc = obj.get('Encoding');
      if (enc.isName()) {
        const e = enc.asName();
        this.vertical = e.endsWith('-V');
        if (!/^Identity-/.test(e)) this.supported = false;
      } else if (enc.isStream()) {
        this.cmap = parseCMap(bytesOf(enc));
        if (this.cmap.partial) this.supported = false;
        this.vertical = enc.get('WMode').isNumber() && enc.get('WMode').asNumber() === 1;
      }
      desc = this.cid.get('FontDescriptor');
      const dw = this.cid.get('DW');
      this.dw = dw.isNumber() ? dw.asNumber() : 1000;
      this.w = new Map();
      this.wRanges = [];
      const w = this.cid.get('W');
      if (w.isArray()) {
        for (let i = 0; i < w.length; ) {
          const c = w.get(i).asNumber();
          const second = w.get(i + 1);
          if (second.isArray()) {
            for (let k = 0; k < second.length; k++) this.w.set(c + k, second.get(k).asNumber());
            i += 2;
          } else {
            this.wRanges.push([c, second.asNumber(), w.get(i + 2).asNumber()]);
            i += 3;
          }
        }
      }
    } else {
      desc = obj.get('FontDescriptor');
      const widths = obj.get('Widths');
      const first = obj.get('FirstChar');
      this.unit = 0.001;
      if (this.type3) {
        const fm = obj.get('FontMatrix');
        this.unit = fm.isArray() && fm.length >= 1 ? Math.abs(fm.get(0).asNumber()) : 0.001;
      }
      if (widths.isArray()) {
        this.first = first.isNumber() ? first.asNumber() : 0;
        this.widths = Array.from({ length: widths.length }, (_, i) => (widths.get(i).isNumber() ? widths.get(i).asNumber() : 0));
        const mw = !isNull(desc) ? desc.get('MissingWidth') : null;
        this.missing = mw?.isNumber() ? mw.asNumber() : 0;
      }
    }
    const flags = !isNull(desc) && desc.isDictionary() && desc.get('Flags').isNumber() ? desc.get('Flags').asNumber() : 0;
    const embedded = !isNull(desc) && desc.isDictionary() && ['FontFile', 'FontFile2', 'FontFile3'].some((k) => !desc.get(k).isNull());
    this.embedded = embedded || this.type3;
    this.serif = Boolean(flags & 2) || /times|serif|georgia|garamond|cambria|palatino|antiqua|bookman|century(?!gothic)|minion|constantia/i.test(this.cleanName);
    this.mono = Boolean(flags & 1) || /courier|mono|consolas|menlo|console/i.test(this.cleanName);
    this.bold = Boolean(flags & 0x40000) || BOLD_RE.test(this.cleanName);
    this.italic = Boolean(flags & 64) || ITALIC_RE.test(this.cleanName);
    const m = fontCatalog.matchPdfFontToCatalog(this.cleanName, { serif: this.serif, mono: this.mono });
    this.family = m.fontFamily;
    this.exact = m.matchedExact;
  }

  width(code) {
    if (this.type0) {
      const cid = this.cmap ? this.cmap.toCid(code) : code;
      const w = this.w.get(cid);
      if (w !== undefined) return w / 1000;
      for (const r of this.wRanges) if (cid >= r[0] && cid <= r[1]) return r[2] / 1000;
      return this.dw / 1000;
    }
    if (this.widths) {
      const i = code - this.first;
      return (i >= 0 && i < this.widths.length ? this.widths[i] : this.missing) * this.unit;
    }
    return this.table()[code]?.w ?? 0;
  }

  /** Untai byte → [kode, panjang byte] berurutan. */
  decode(b, each) {
    if (!this.type0) {
      for (let i = 0; i < b.length; i++) each(b[i], 1, i);
      return;
    }
    const spaces = this.cmap?.spaces;
    if (!spaces?.length) {
      for (let i = 0; i + 1 < b.length; i += 2) each(b[i] * 256 + b[i + 1], 2, i);
      return;
    }
    for (let i = 0; i < b.length; ) {
      let len = 0;
      for (const s of spaces) {
        if (i + s.len > b.length) continue;
        let ok = true;
        for (let k = 0; k < s.len; k++) if (b[i + k] < s.lo[k] || b[i + k] > s.hi[k]) ok = false;
        if (ok) {
          len = s.len;
          break;
        }
      }
      len = len || Math.min(spaces[0].len, b.length - i);
      let code = 0;
      for (let k = 0; k < len; k++) code = code * 256 + b[i + k];
      each(code, len, i);
      i += len;
    }
  }

  /** Font sederhana: huruf dan lebar ke-256 kodenya menurut MuPDF (menangani Encoding, Differences, dan font standar). */
  table() {
    this._table ||= this.type0 ? [] : this.doc.probe.simpleTable(this);
    return this._table;
  }

  get toUnicode() {
    if (this._uni === undefined) {
      this._uni = null;
      try {
        const tu = this.obj.get('ToUnicode');
        if (tu.isStream()) this._uni = parseCMap(bytesOf(tu)).uni;
      } catch {
        this._uni = null;
      }
    }
    return this._uni;
  }

  /** Byte kode untuk sebuah huruf, atau null bila font (yang sering hanya sebagian tertanam) tidak punya bentuknya. */
  codeFor(ch) {
    if (this.known.has(ch)) return this.known.get(ch);
    if (this.codeCache.has(ch)) return this.codeCache.get(ch);
    let found = null;
    const candidates = [];
    if (!this.type0) this.table().forEach((g, code) => g?.u === ch && candidates.push([code]));
    else if (this.toUnicode && this.supported) {
      const len = this.cmap?.spaces?.[0]?.len || 2;
      for (const [code, u] of this.toUnicode) {
        if (u === ch) candidates.push(Array.from({ length: len }, (_, k) => (code >> (8 * (len - 1 - k))) & 255));
      }
    }
    for (const bytes of candidates.slice(0, 4)) {
      if (this.width(toInt(bytes)) > 0 && (ch === ' ' || this.doc.probe.visible(this, bytes))) {
        found = bytes;
        break;
      }
    }
    this.codeCache.set(ch, found);
    return found;
  }
}

/** Dokumen kecil di memori untuk menanyai MuPDF: huruf apa yang dihasilkan sebuah kode, dan apakah bentuknya ada. */
class FontProbe {
  constructor(mupdf) {
    this.mupdf = mupdf;
    this.pdf = null;
    this.refs = new Map();
  }

  page(font, ops, size, use) {
    this.pdf ||= new this.mupdf.PDFDocument();
    const { pdf } = this;
    if (!this.refs.has(font)) this.refs.set(font, pdf.graftObject(font.obj));
    const res = pdf.newDictionary();
    const fonts = pdf.newDictionary();
    fonts.put('F', this.refs.get(font));
    res.put('Font', fonts);
    pdf.insertPage(-1, pdf.addPage([0, 0, size, size], 0, res, ops));
    const page = pdf.loadPage(pdf.countPages() - 1);
    try {
      return use(page);
    } finally {
      destroyQuietly(page);
      pdf.deletePage(pdf.countPages() - 1);
    }
  }

  simpleTable(font) {
    const out = [];
    try {
      const ops = Array.from({ length: 256 }, (_, c) => `BT /F 1 Tf ${c * 10} 5 Td ${hexStr([c])} Tj ET`).join('\n');
      this.page(font, ops, 2560, (page) => {
        for (const g of collectGlyphs(this.mupdf, page).glyphs) {
          const code = Math.round(g.x / 10);
          let w = 0;
          try {
            w = g.font.advanceGlyph(g.gid, 0);
          } catch {
            w = 0;
          }
          out[code] = { u: g.u, w };
        }
      });
    } catch {
      // font rusak: tidak ada huruf yang bisa dipakai ulang
    }
    return out;
  }

  visible(font, bytes) {
    try {
      return this.page(font, `BT /F 40 Tf 12 20 Td ${hexStr(bytes)} Tj ET`, 64, (page) => {
        const px = page.toPixmap(this.mupdf.Matrix.identity, this.mupdf.ColorSpace.DeviceGray, false, false);
        try {
          return px.getPixels().some((v) => v < 160);
        } finally {
          destroyQuietly(px);
        }
      });
    } catch {
      return false;
    }
  }

  destroy() {
    destroyQuietly(this.pdf);
    this.pdf = null;
    this.refs.clear();
  }
}

// ============================================================================
// 4. HURUF MENURUT MUPDF (teks Unicode, warna)
// ============================================================================
/** Semua huruf yang digambar MuPDF, berurutan. `dup` menandai gambar ulang huruf yang sama (isi lalu garis tepi). */
function collectGlyphs(mupdf, page) {
  const glyphs = [];
  const events = [];
  const take = (kind) => (text, ...rest) => {
    const ctm = kind === 'stroke' || kind === 'clipStroke' ? rest[1] : rest[0];
    const colored = kind === 'fill' ? [rest[1], rest[2]] : kind === 'stroke' ? [rest[2], rest[3]] : null;
    const color = colored ? colorToHex(mupdf, colored[0], colored[1]) : null;
    const ev = { kind, from: glyphs.length, to: 0 };
    text.walk({
      showGlyph(font, trm, gid, uni) {
        const u = uni > 0 ? String.fromCodePoint(uni) : '';
        // Ligatur ("fi") dilaporkan sebagai satu bentuk diikuti huruf tambahan tanpa bentuk.
        if (gid < 0) {
          if (glyphs.length > ev.from) glyphs[glyphs.length - 1].u += u;
          return;
        }
        const x = trm[4] * ctm[0] + trm[5] * ctm[2] + ctm[4];
        const y = trm[4] * ctm[1] + trm[5] * ctm[3] + ctm[5];
        glyphs.push({ x, y, gid, u, color, font, ev });
      },
    });
    ev.to = glyphs.length;
    if (ev.to > ev.from) events.push(ev);
    destroyQuietly(text);
    if (colored) destroyQuietly(colored[0]);
  };
  const device = new mupdf.Device({
    fillText: take('fill'),
    strokeText: take('stroke'),
    clipText: take('clip'),
    clipStrokeText: take('clipStroke'),
    ignoreText: take('ignore'),
  });
  try {
    page.runPageContents(device, mupdf.Matrix.identity);
    device.close();
  } finally {
    destroyQuietly(device);
  }
  return { glyphs, events };
}

const colorCache = new Map();
function colorToHex(mupdf, space, color) {
  const n = color.length;
  const simple = n === 1 ? space.isGray() : n === 3 ? space.isRGB() : n === 4 ? space.isCMYK() : false;
  const key = `${simple ? n : space.pointer}|${color.map((v) => v.toFixed(4)).join(',')}`;
  let hex = simple ? colorCache.get(key) : null;
  if (hex) return hex;
  // CMYK, warna khusus, dan Lab: biarkan MuPDF yang mengubahnya supaya sama dengan yang tampil di layar.
  if (simple && n < 4) hex = rgb01ToHex(color);
  else {
    let px = null;
    let dev = null;
    const area = new mupdf.Path();
    try {
      px = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, 1, 1], false);
      px.clear(255);
      dev = new mupdf.DrawDevice(mupdf.Matrix.identity, px);
      area.rect(0, 0, 1, 1);
      dev.fillPath(area, false, mupdf.Matrix.identity, space, color, 1);
      dev.close();
      hex = rgb01ToHex(Array.from(px.getPixels().slice(0, 3), (v) => v / 255));
    } catch {
      hex = '#000000';
    } finally {
      destroyQuietly(dev, px, area);
    }
  }
  if (simple) {
    if (colorCache.size > 500) colorCache.clear();
    colorCache.set(key, hex);
  }
  return hex;
}

// ============================================================================
// 5. PENAFSIR HALAMAN
// ============================================================================
/** Satu aliran isi yang bisa disunting: halaman, atau satu pemakaian Form XObject. */
class Container {
  constructor(kind, bytes, res, extra = {}) {
    this.kind = kind;
    this.bytes = bytes;
    this.res = res; // kamus Resources (PDFObject) atau null
    this.edits = []; // {start, end, text}
    this.textOps = new Map(); // operator teks → {remove:Set, inserts:Map}
    this.added = new Map(); // jenis → Map(nama → objek)
    this.dos = [];
    this.touched = false;
    Object.assign(this, extra);
  }

  lookup(kind, name) {
    if (!this.res) return null;
    const d = this.res.get(kind);
    if (isNull(d) || !d.isDictionary()) return null;
    const o = d.get(name);
    return isNull(o) ? null : o;
  }

  /** Daftarkan resource dengan nama yang belum dipakai; objek yang sama memakai nama yang sama. */
  addResource(pdfDoc, kind, ref, prefix) {
    const num = ref.isIndirect() ? ref.asIndirect() : 0;
    if (!this.names) this.names = new Map();
    if (!this.names.has(kind)) {
      const used = new Map();
      const d = this.res?.get(kind);
      if (!isNull(d) && d.isDictionary()) d.forEach((v, k) => used.set(String(k), v.isIndirect() ? v.asIndirect() : -1));
      this.names.set(kind, used);
    }
    const used = this.names.get(kind);
    if (num) for (const [k, v] of used) if (v === num) return k;
    let n = 1;
    while (used.has(`${prefix}${n}`)) n++;
    const name = `${prefix}${n}`;
    used.set(name, num || -1);
    if (!this.added.has(kind)) this.added.set(kind, new Map());
    this.added.get(kind).set(name, ref);
    return name;
  }
}

/** Satu pasangan q … Q (atau akar aliran): tempat "keluar" bila area potong terlalu sempit untuk isi baru. */
const newLevel = (container, parent, outer) => ({ container, parent, outer, closePos: -1, closeInText: false });

const BLACK = { raw: '0 g', cs: null };
const initialState = (ctm) => ({
  ctm, font: null, fs: 0, tc: 0, tw: 0, th: 1, tl: 0, rise: 0, tr: 0, fill: BLACK, stroke: BLACK, lw: 1, gs: [], clip: null,
});

function interpretPage(mupdf, doc, page, pageObj) {
  const model = {
    ops: [], chars: [], images: [], rules: [], areas: [], containers: [], unreadable: false, openLevels: 0,
  };
  const base = page.getTransform();
  const contents = pageObj.get('Contents');
  const pieces = [];
  const readPiece = (o) => {
    if (isNull(o) || !o.isStream()) return;
    try {
      pieces.push(bytesOf(o));
    } catch {
      model.unreadable = true;
    }
  };
  if (contents.isArray()) for (let i = 0; i < contents.length; i++) readPiece(contents.get(i));
  else readPiece(contents);
  let total = 0;
  for (const p of pieces) total += p.length + 1;
  const bytes = new Uint8Array(total);
  let at = 0;
  for (const p of pieces) {
    bytes.set(p, at);
    at += p.length;
    bytes[at++] = 10;
  }
  const resObj = pageObj.getInheritable('Resources');
  const structKey = pageObj.get('StructParents');
  const root = new Container('page', bytes, isNull(resObj) ? null : resObj, {
    structParents: structKey.isNumber() ? structKey.asNumber() : -1,
  });
  model.page = root;

  const run = (container, state0, parentDo, depth) => {
    model.containers.push(container);
    container.parentDo = parentDo;
    const lx = new Lexer(container.bytes);
    const rootLevel = newLevel(container, null, null);
    let level = rootLevel;
    let s = state0;
    const stack = [];
    let args = [];
    let start = -1;
    let inText = false;
    let tlm = IDENTITY;
    let tx = 0;
    let textClip = null; // teks Tr 4–7 di BT … ET ini: { ops, paints: kotak-kotak yang digambar lewat bentuk hurufnya }
    const marks = [];
    let path = null;
    let cur = [0, 0];
    let clipRule = false;
    const num = (i) => (typeof args[i] === 'number' ? args[i] : 0);
    const fontOf = (ref) => {
      const key = ref.isIndirect() ? ref.asIndirect() : ref.toString();
      if (!doc.fonts.has(key)) {
        let f = null;
        try {
          f = ref.isDictionary() ? new DocFont(doc, ref) : null;
        } catch {
          f = null;
        }
        doc.fonts.set(key, f);
      }
      return doc.fonts.get(key);
    };

    const showText = (opName, end) => {
      if (opName === '"') s = { ...s, tw: num(0), tc: num(1) };
      if (opName !== 'Tj' && opName !== 'TJ') {
        tlm = mul([1, 0, 0, 1, 0, -s.tl], tlm);
        tx = 0;
      }
      const operand = args[args.length - 1];
      const list = Array.isArray(operand) ? operand : [operand];
      const op = {
        container, start, end, name: opName, level, st: s, tlm, txStart: tx, chars: [], elems: [], marks: marks.slice(), textClip, seq: model.ops.length,
        written: marks.some(isWritten),
      };
      if (s.tr >= 4) {
        op.textClip = textClip ||= { ops: [], paints: [] };
        textClip.ops.push(op);
      }
      const { font } = s;
      const trm = mul([s.fs * s.th, 0, 0, s.fs, 0, s.rise], mul(tlm, s.ctm));
      const m = [trm[0], trm[1], trm[2], trm[3]];
      const step = mul(tlm, s.ctm);
      for (const el of list) {
        if (typeof el === 'number') {
          tx -= (el / 1000) * s.fs * s.th;
          op.elems.push(el);
        } else if (el instanceof Str && font) {
          const part = [];
          font.decode(el.b, (code, len, i) => {
            const w0 = font.width(code);
            const bytesOfCode = el.b.slice(i, i + len);
            const extra = s.tc + (len === 1 && code === 32 ? s.tw : 0);
            const c = {
              op, i: op.chars.length, code: bytesOfCode, w0, extra, tx, m, x: trm[4] + tx * step[0], y: trm[5] + tx * step[1], u: '', color: '#000000', seq: 0,
            };
            op.chars.push(c);
            part.push(c);
            c.seq = model.chars.length;
            model.chars.push(c);
            tx += (w0 * s.fs + extra) * s.th;
          });
          op.elems.push(part);
        } else if (el instanceof Str) model.unreadable = true;
      }
      op.txEnd = tx;
      model.ops.push(op);
    };

    const addPoint = (x, y) => {
      const p = apply(s.ctm, x, y);
      path.pts.push(p);
      cur = [x, y];
      return p;
    };
    const ensurePath = () => {
      path ||= { subs: [], pts: [] };
      return path;
    };
    const paint = (fill, stroke, end) => {
      if (path) {
        const scale = Math.sqrt(Math.abs(s.ctm[0] * s.ctm[3] - s.ctm[1] * s.ctm[2]));
        if ((fill || stroke) && path.pts.length) {
          // Garis juga tampak lewat bentuk huruf; tebalnya ikut dihitung.
          const [x0, y0, x1, y1] = boundsOf(path.pts);
          const pad = fill ? 0 : (s.lw * scale) / 2;
          s.within?.push([x0 - pad, y0 - pad, x1 + pad, y1 + pad]);
        }
        if ((fill || stroke) && !clipRule) {
          const owner = { container, start, end, subs: path.subs, level, st: s, removed: new Set(), written: marks.some(isWritten) };
          for (const sub of path.subs) {
            if (!sub.box && sub.pts.length) sub.box = boundsOf(sub.pts);
            if (!sub.box) continue;
            const [x0, y0, x1, y1] = sub.box;
            const pad = stroke && !fill ? (s.lw * scale) / 2 : 0;
            const w = x1 - x0;
            const h = y1 - y0;
            const thin = (v) => v + pad * 2 <= 3;
            const entry = { box: [x0, y0, x1, y1], pad, sub, owner, simple: sub.simple, color: fill ? s.fill : s.stroke };
            if (thin(h) && w > h * 1.5) model.rules.push({ ...entry, dir: 'h' });
            else if (thin(w) && h > w * 1.5) model.rules.push({ ...entry, dir: 'v' });
            else if (sub.rect && w > 6 && h > 6) model.areas.push(sub.box);
          }
        }
        if (clipRule && path.pts.length) s = { ...s, clip: s.clip ? intersect(s.clip, boundsOf(path.pts)) : boundsOf(path.pts) };
      }
      path = null;
      clipRule = false;
    };
    const setColor = (key, value) => {
      s = { ...s, [key]: value };
    };

    const addImage = (entry) => {
      model.images.push(entry);
      s.within?.push(boundsOf(quadOf(s.ctm, 0, 0, 1, 1)));
    };
    const drawXObject = (end) => {
      const name = args[0]?.n;
      const xo = name ? container.lookup('XObject', name) : null;
      if (!xo) return;
      const sub = xo.get('Subtype');
      const kind = sub.isName() ? sub.asName() : '';
      const entry = { container, start, end, name, xo, kind, st: s, level, marks: marks.slice(), inText, seq: model.ops.length };
      container.dos.push(entry);
      if (kind === 'Image') addImage(entry);
      else if (kind === 'Form' && depth < 12) {
        let formBytes = null;
        try {
          formBytes = bytesOf(xo);
        } catch {
          return;
        }
        const mt = xo.get('Matrix');
        const fm = mt.isArray() && mt.length >= 6 ? Array.from({ length: 6 }, (_, i) => mt.get(i).asNumber()) : IDENTITY;
        const ctm = mul(fm, s.ctm);
        const bb = xo.get('BBox');
        let { clip } = s;
        if (bb.isArray() && bb.length >= 4) {
          const v = [0, 1, 2, 3].map((i) => bb.get(i).asNumber());
          const box = boundsOf(quadOf(ctm, v[0], v[1], v[2], v[3]));
          clip = clip ? intersect(clip, box) : box;
        }
        const r = xo.get('Resources');
        const sp = xo.get('StructParents');
        const child = new Container('form', formBytes, isNull(r) ? container.res : r, {
          ref: xo, structParents: sp.isNumber() ? sp.asNumber() : -1,
        });
        run(child, { ...s, ctm, clip }, entry, depth + 1);
      }
    };

    const handle = (o, end) => {
      switch (o) {
        case 'q':
          stack.push({ s, level });
          level = newLevel(container, level, s);
          level.openPos = start;
          break;
        case 'Q':
          if (stack.length) {
            level.closePos = end;
            level.closeInText = inText;
            ({ s, level } = stack.pop());
          }
          break;
        case 'cm':
          s = { ...s, ctm: mul([num(0), num(1), num(2), num(3), num(4), num(5)], s.ctm) };
          break;
        case 'BT':
          inText = true;
          tlm = IDENTITY;
          tx = 0;
          textClip = null;
          break;
        case 'ET':
          inText = false;
          if (textClip?.ops.length) s = { ...s, within: textClip.paints };
          break;
        case 'Tc':
          s = { ...s, tc: num(0) };
          break;
        case 'Tw':
          s = { ...s, tw: num(0) };
          break;
        case 'Tz':
          s = { ...s, th: num(0) / 100 };
          break;
        case 'TL':
          s = { ...s, tl: num(0) };
          break;
        case 'Ts':
          s = { ...s, rise: num(0) };
          break;
        case 'Tr':
          s = { ...s, tr: num(0) };
          if (s.tr >= 4) textClip ||= { ops: [], paints: [] };
          break;
        case 'Tf': {
          const ref = args[0] instanceof Name ? container.lookup('Font', args[0].n) : null;
          s = { ...s, font: ref ? fontOf(ref) : null, fontRef: ref, fs: num(1) };
          break;
        }
        case 'Td':
          tlm = mul([1, 0, 0, 1, num(0), num(1)], tlm);
          tx = 0;
          break;
        case 'TD':
          s = { ...s, tl: -num(1) };
          tlm = mul([1, 0, 0, 1, num(0), num(1)], tlm);
          tx = 0;
          break;
        case 'Tm':
          tlm = [num(0), num(1), num(2), num(3), num(4), num(5)];
          tx = 0;
          break;
        case 'T*':
          tlm = mul([1, 0, 0, 1, 0, -s.tl], tlm);
          tx = 0;
          break;
        case 'Tj':
        case 'TJ':
        case "'":
        case '"':
          showText(o, end);
          break;
        case 'w':
          s = { ...s, lw: num(0) };
          break;
        case 'gs': {
          const g = args[0] instanceof Name ? container.lookup('ExtGState', args[0].n) : null;
          if (!g) break;
          const next = { ...s, gs: [...s.gs, g] };
          const f = g.get('Font');
          if (f.isArray() && f.length >= 2) {
            next.fontRef = f.get(0);
            next.font = fontOf(f.get(0));
            next.fs = f.get(1).asNumber();
          }
          if (g.get('LW').isNumber()) next.lw = g.get('LW').asNumber();
          s = next;
          break;
        }
        case 'g':
        case 'rg':
        case 'k':
          setColor('fill', { raw: `${args.map((v) => fmt(v)).join(' ')} ${o}`, cs: null });
          break;
        case 'G':
        case 'RG':
        case 'K':
          setColor('stroke', { raw: `${args.map((v) => fmt(v)).join(' ')} ${o.toLowerCase()}`, cs: null });
          break;
        case 'cs':
        case 'CS':
          setColor(o === 'cs' ? 'fill' : 'stroke', { raw: null, cs: args[0]?.n || 'DeviceGray', container });
          break;
        case 'sc':
        case 'scn':
        case 'SC':
        case 'SCN': {
          const key = o[0] === 's' ? 'fill' : 'stroke';
          const last = args[args.length - 1];
          setColor(key, {
            ...(s[key].cs ? s[key] : { cs: 'DeviceGray', container }),
            args: args.filter((v) => typeof v === 'number'),
            pattern: last instanceof Name ? last.n : null,
          });
          break;
        }
        case 're': {
          ensurePath();
          const [x, y, w, h] = [num(0), num(1), num(2), num(3)];
          const pts = quadOf(s.ctm, x, y, x + w, y + h);
          path.pts.push(...pts);
          path.subs.push({ start, end, box: boundsOf(pts), rect: true, simple: true, pts });
          cur = [x, y];
          break;
        }
        case 'm':
          ensurePath();
          path.subs.push({ start, end, pts: [addPoint(num(0), num(1))], simple: true });
          break;
        case 'l': {
          ensurePath();
          const sub = path.subs[path.subs.length - 1];
          const p = addPoint(num(0), num(1));
          if (sub && !sub.rect) {
            sub.pts.push(p);
            sub.end = end;
            if (sub.pts.length > 5) sub.simple = false;
          }
          break;
        }
        case 'c':
        case 'v':
        case 'y': {
          ensurePath();
          const sub = path.subs[path.subs.length - 1];
          for (let i = 0; i + 1 < args.length; i += 2) {
            const p = addPoint(num(i), num(i + 1));
            if (sub && !sub.rect) sub.pts.push(p);
          }
          if (sub && !sub.rect) {
            sub.end = end;
            sub.simple = false;
          }
          break;
        }
        case 'h': {
          const sub = path?.subs[path.subs.length - 1];
          if (sub && !sub.rect) sub.end = end;
          break;
        }
        case 'W':
        case 'W*':
          clipRule = true;
          break;
        case 'n':
          paint(false, false, end);
          break;
        case 'f':
        case 'F':
        case 'f*':
          paint(true, false, end);
          break;
        case 'S':
        case 's':
          paint(false, true, end);
          break;
        case 'B':
        case 'B*':
        case 'b':
        case 'b*':
          paint(true, true, end);
          break;
        case 'BMC':
        case 'BDC': {
          let props = args[1];
          let mcid = -1;
          let actual = false;
          if (props instanceof Map) {
            if (typeof props.get('MCID') === 'number') mcid = props.get('MCID');
            actual = props.has('ActualText');
          } else if (props instanceof Name) {
            const d = container.lookup('Properties', props.n);
            if (d) {
              if (d.get('MCID').isNumber()) mcid = d.get('MCID').asNumber();
              actual = !d.get('ActualText').isNull();
            }
          } else props = null;
          marks.push({ container, start, end, tag: args[0]?.n || 'Span', props, mcid, actual, st: s, level });
          break;
        }
        case 'EMC': {
          const m = marks.pop();
          if (m) m.close = end;
          break;
        }
        case 'Do':
          drawXObject(end);
          break;
        case 'sh':
          s.within?.push([-1e9, -1e9, 1e9, 1e9]);
          break;
        default:
      }
    };

    for (;;) {
      lx.skip();
      const from = lx.p; // dicatat di sini: membaca larik atau kamus menggerakkan posisi berkali-kali
      const t = lx.next();
      if (t === END) break;
      if (start < 0) start = from;
      if (!(t instanceof Op)) {
        args.push(t);
        continue;
      }
      if (t.o === 'true' || t.o === 'false' || t.o === 'null') {
        args.push(t);
        continue;
      }
      if (t.o === 'BI') {
        const img = lx.inlineImage();
        if (img) addImage({ container, start, end: lx.p, kind: 'Inline', inline: img, st: s, level, marks: marks.slice(), inText, seq: model.ops.length });
      } else handle(t.o, lx.p);
      args = [];
      start = -1;
    }
    container.openLevels = stack.length;
    container.openText = inText;
  };

  run(root, initialState(base), null, 0);
  alignWithMuPDF(mupdf, page, model);
  return model;
}

/**
 * Pasangkan huruf hasil penafsir dengan huruf yang dilaporkan MuPDF. Keduanya berurutan sama; posisi dipakai sebagai bukti.
 * Huruf tanpa pasangan (lapisan tersembunyi, font yang tidak dikenal) tetap tanpa teks dan tidak akan disunting.
 */
function alignWithMuPDF(mupdf, page, model) {
  const { glyphs, events } = collectGlyphs(mupdf, page);
  const mine = model.chars;
  let misses = 0;
  let i = 0;
  let prev = null;
  const near = (c, g) => {
    const tol = 0.4 + Math.hypot(c.m[2], c.m[3]) * 0.03;
    return Math.abs(c.x - g.x) < tol && Math.abs(c.y - g.y) < tol;
  };
  for (const ev of events) {
    if (prev && ev.kind !== 'fill' && prev.to - prev.from === ev.to - ev.from && prev.matched?.op.st.tr >= 2) {
      const a = glyphs[prev.from];
      const b = glyphs[ev.from];
      if (a.gid === b.gid && Math.abs(a.x - b.x) < 0.01 && Math.abs(a.y - b.y) < 0.01) continue;
    }
    for (let j = ev.from; j < ev.to; j++) {
      const g = glyphs[j];
      let k = i;
      const limit = Math.min(mine.length, i + (misses > 3 ? 60 : 4000));
      while (k < limit && !near(mine[k], g)) k++;
      if (k >= limit) {
        misses++;
        continue;
      }
      misses = 0;
      const c = mine[k];
      c.u = g.u;
      c.gid = g.gid;
      if (g.color) c.color = g.color;
      c.ok = true;
      c.hidden = ev.kind === 'ignore';
      if (!ev.matched) ev.matched = c;
      i = k + 1;
      const f = c.op.st.font;
      if (f && !f.styled) {
        f.styled = true;
        try {
          if (g.font.isBold()) f.bold = true;
          if (g.font.isItalic()) f.italic = true;
          if (g.font.isSerif()) f.serif = true;
          if (g.font.isMono()) f.mono = true;
          const match = fontCatalog.matchPdfFontToCatalog(f.cleanName || g.font.getName(), { serif: f.serif, mono: f.mono });
          f.family = match.fontFamily;
          f.exact = match.matchedExact;
        } catch {
          // nama keluarga dari kamus font tetap dipakai
        }
      }
    }
    prev = ev;
  }
  for (const c of mine) {
    if (!c.ok || c.hidden) continue;
    const f = c.op.st.font;
    if (f && c.u.length === 1 && !f.known.has(c.u) && !/\s/.test(c.u)) f.known.set(c.u, c.code);
  }
}

// ============================================================================
// 6. STRUKTUR DOKUMEN BERTANDA (tagged PDF)
// ============================================================================
const BLOCK_TAGS = new Set([
  'P', 'H', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'Title', 'LBody', 'Lbl', 'LI', 'TD', 'TH', 'Caption', 'Note', 'FENote', 'BlockQuote', 'TOCI',
  'Div', 'Sect', 'Art', 'Part', 'Document', 'Table', 'TR', 'Figure', 'Formula', 'Form', 'Index', 'L', 'TOC',
]);

/** Paragraf/sel mana yang memiliki sebuah potongan isi. Bila dokumen punya tanda ini, batas sel tabel dan paragraf tidak perlu ditebak. */
class StructureIndex {
  constructor(pdfDoc) {
    this.cache = new Map();
    this.pages = new Map();
    try {
      const root = core.getCatalog(pdfDoc).get('StructTreeRoot');
      this.tree = root.isDictionary() ? root.get('ParentTree') : null;
      this.roles = root.isDictionary() ? root.get('RoleMap') : null;
      if (isNull(this.tree)) this.tree = null;
    } catch {
      this.tree = null;
    }
  }

  find(node, key, depth = 0) {
    if (isNull(node) || depth > 20) return null;
    const nums = node.get('Nums');
    if (nums.isArray()) {
      for (let i = 0; i + 1 < nums.length; i += 2) if (nums.get(i).asNumber() === key) return nums.get(i + 1);
      return null;
    }
    const kids = node.get('Kids');
    if (kids.isArray()) {
      for (let i = 0; i < kids.length; i++) {
        const lim = kids.get(i).get('Limits');
        if (lim.isArray() && (lim.get(0).asNumber() > key || lim.get(1).asNumber() < key)) continue;
        const hit = this.find(kids.get(i), key, depth + 1);
        if (hit) return hit;
      }
    }
    return null;
  }

  block(structParents, mcid) {
    if (!this.tree || structParents < 0 || mcid < 0) return null;
    const key = `${structParents}|${mcid}`;
    if (this.cache.has(key)) return this.cache.get(key);
    let out = null;
    try {
      if (!this.pages.has(structParents)) this.pages.set(structParents, this.find(this.tree, structParents));
      const arr = this.pages.get(structParents);
      let el = arr?.isArray() && mcid < arr.length ? arr.get(mcid) : null;
      for (let d = 0; el && !isNull(el) && el.isDictionary() && d < 30; d++) {
        const st = el.get('S');
        let tag = st.isName() ? st.asName() : '';
        if (!BLOCK_TAGS.has(tag) && !isNull(this.roles)) {
          const r = this.roles.get(tag);
          if (r.isName()) tag = r.asName();
        }
        if (BLOCK_TAGS.has(tag)) {
          out = { id: el.isIndirect() ? el.asIndirect() : key, tag };
          break;
        }
        el = el.get('P');
      }
    } catch {
      out = null;
    }
    this.cache.set(key, out);
    return out;
  }
}

// ============================================================================
// 7. HURUF → BARIS → PARAGRAF
// ============================================================================
const isSpace = (t) => t === ' ' || /^[\s\u00a0\u2000-\u200b\u3000]*$/.test(t);
/** Huruf rangkap seperti "ﬁ" menjadi huruf-hurufnya: di halaman pengguna membaca "final", bukan satu huruf khusus lalu "nal". */
const splitLigatures = (t) => t.replace(/[\ufb00-\ufb06]/g, (x) => x.normalize('NFKC'));
const BULLETS = '•◦▪‣●○■□♦➢➤✓✔⁃∙·❖\uf0b7\uf0a7\uf076\uf0d8\uf0fc\uf02d\uf06f';
const MARKER_RE = new RegExp(`^([${BULLETS}]|[-–—*o]|\\(?\\d{1,3}[.)]|\\(?[a-zA-Z][.)]|\\(?[ivxIVX]{1,5}[.)])$`);
const RTL_RE = /[\u0590-\u08ff\ufb1d-\ufdff\ufe70-\ufefc]/;

const median = (arr, fallback = 0) => {
  if (!arr.length) return fallback;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.floor((s.length - 1) / 2)];
};

/** Ukuran per operator teks, dalam ruang tampilan. */
function measureOp(op) {
  const c = op.chars[0];
  if (!c || op.size !== undefined) return op;
  op.size = Math.hypot(c.m[2], c.m[3]);
  op.ux = Math.hypot(c.m[0], c.m[1]);
  op.angle = (Math.atan2(c.m[1], c.m[0]) * 180) / Math.PI;
  const { st } = op;
  op.perText = st.fs && st.th ? op.ux / (st.fs * st.th) / 1 : 0; // satuan tx → titik tampilan
  op.perText = Math.abs(st.fs * st.th) > 1e-9 ? op.ux / Math.abs(st.fs * st.th) : 0;
  return op;
}

/** Teks yang bisa disunting di halaman, dikelompokkan menjadi segmen baris (satu segmen = satu kolom/sel di satu baris). */
function buildSegments(model, chars, structure, scanned = false) {
  const buckets = new Map();
  const seen = new Map();
  for (const c of chars) {
    const op = measureOp(c.op);
    if (!c.ok || inScan(c) !== scanned || !(op.size > 0.5) || !(op.ux > 0.01) || op.st.font?.vertical) continue;
    if (!c.u) c.u = c.w0 > 0 ? '\ufffd' : '';
    if (c.u === '\u00a0') c.nbsp = true;
    c.u = splitLigatures(c.u.replace(/\u00a0/g, ' ').replace(/[\u0000-\u001f]/g, ' '));
    c.adv = (c.w0 * op.st.fs + c.extra) * op.st.th * (op.perText || 0) * Math.sign(op.st.fs * op.st.th || 1);
    c.size = op.size;
    c.angle = op.angle;
    c.font = op.st.font;
    c.twins = null; // cetakan lain dari huruf yang sama, menurut urutan digambar
    c.top = c;
    if (c.u) {
      // Huruf yang dicetak dua kali nyaris di tempat sama (tebal palsu, bayangan) adalah satu huruf bagi pengguna.
      const reach = op.size * 0.1;
      let twin = null;
      for (let a = Math.floor((c.x - reach) / 4); a <= Math.floor((c.x + reach) / 4) && !twin; a++) {
        for (let b = Math.floor((c.y - reach) / 4); b <= Math.floor((c.y + reach) / 4) && !twin; b++) {
          for (const p of seen.get(a * 100003 + b) || []) {
            if (p.top.op !== op && p.u === c.u && Math.abs(p.top.x - c.x) < reach && Math.abs(p.top.y - c.y) < reach && Math.abs(p.size - c.size) < 0.5) twin = p;
          }
        }
      }
      if (twin) {
        // Warna dan gaya yang dilihat pengguna adalah milik cetakan teratas, kecuali bila itu hanya garis luar hurufnya.
        const { top } = twin;
        if (op.st.tr % 4 === 1 && top.op.st.tr % 4 !== 1) (top.twins ||= []).push(c);
        else {
          c.twins = [...(top.twins || []), top];
          twin.top = c;
        }
        continue;
      }
      const cell = Math.floor(c.x / 4) * 100003 + Math.floor(c.y / 4);
      if (seen.has(cell)) seen.get(cell).push(c);
      else seen.set(cell, [c]);
    }
    let key = Math.round(op.angle);
    if (key === -180) key = 180;
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(c);
  }

  const groups = [];
  for (const [key, found] of buckets) {
    const list = found.map((c) => c.top);
    const angle = Math.abs(median(list.map((c) => c.angle)) - key) < 0.05 ? key : median(list.map((c) => c.angle));
    const rad = (angle * Math.PI) / 180;
    const cos = Math.cos(rad);
    const sin = Math.sin(rad);
    for (const c of list) {
      c.pu = c.x * cos + c.y * sin;
      c.pv = -c.x * sin + c.y * cos;
    }
    // Garis pembatas dalam kerangka sudut ini.
    const rules = [];
    for (const r of model.rules) {
      const b = boundsOf([[r.box[0], r.box[1]], [r.box[2], r.box[1]], [r.box[2], r.box[3]], [r.box[0], r.box[3]]].map(([x, y]) => [x * cos + y * sin, -x * sin + y * cos]));
      rules.push({ r, b, h: b[2] - b[0] > b[3] - b[1] });
    }
    const walls = rules.map((x) => x);
    for (const a of model.areas) {
      const b = boundsOf([[a[0], a[1]], [a[2], a[1]], [a[2], a[3]], [a[0], a[3]]].map(([x, y]) => [x * cos + y * sin, -x * sin + y * cos]));
      if (b[3] - b[1] < 9 || b[2] - b[0] < 9) continue;
      walls.push({ area: b, b: [b[0], b[1], b[2], b[1]], h: true }, { area: b, b: [b[0], b[3], b[2], b[3]], h: true });
      walls.push({ area: b, b: [b[0], b[1], b[0], b[3]], h: false }, { area: b, b: [b[2], b[1], b[2], b[3]], h: false });
    }

    // a. Potongan: huruf berurutan pada garis dasar yang sama.
    const chunks = [];
    let ch = null;
    for (const c of list) {
      const block = c.op.block === undefined ? (c.op.block = blockOfOp(c.op, structure)) : c.op.block;
      if (ch && ch.block?.id === block?.id && Math.abs(c.pv - ch.v) < 0.04 * c.size + 0.02 && Math.abs(c.size - ch.size) < 0.03 * c.size) {
        const gap = c.pu - ch.u1;
        if (gap > -0.4 * c.size && gap < 1.2 * c.size) {
          ch.chars.push(c);
          ch.u1 = Math.max(ch.u1, c.pu + c.adv);
          continue;
        }
      }
      ch = { chars: [c], v: c.pv, u0: c.pu, u1: c.pu + c.adv, size: c.size, block };
      chunks.push(ch);
    }
    for (const k of chunks) k.blank = k.chars.every((c) => isSpace(c.u));

    // b. Baris: potongan pada garis dasar sama; angka pangkat/catatan kaki yang menempel ikut baris induknya.
    const rows = [];
    const order = chunks.filter((k) => !k.blank).sort((a, b) => a.v - b.v || a.u0 - b.u0);
    const late = [];
    for (const k of order) {
      const row = rows.length ? rows.slice(-6).find((r) => Math.abs(r.v - k.v) < 0.08 * Math.max(k.size, r.size)) : null;
      if (row) {
        row.items.push(k);
        row.size = Math.max(row.size, k.size);
      } else rows.push({ v: k.v, size: k.size, items: [k] });
    }
    for (const r of rows) {
      const small = r.items.filter((k) => k.size <= 24);
      for (const k of small) {
        const host = rows.find(
          (h) => h !== r && h.size * 0.8 > k.size && k.v > h.v - 0.65 * h.size && k.v < h.v + 0.3 * h.size
            && h.items.some((n) => n.size * 0.8 > k.size && (Math.abs(k.u0 - n.u1) < 0.35 * n.size || Math.abs(n.u0 - k.u1) < 0.35 * n.size))
        );
        if (host) late.push([r, k, host]);
      }
    }
    for (const [r, k, host] of late) {
      r.items.splice(r.items.indexOf(k), 1);
      host.items.push(k);
    }
    const blanks = chunks.filter((k) => k.blank);
    const liveRows = rows.filter((r) => r.items.length).sort((a, b) => a.v - b.v);
    for (const k of blanks) {
      const row = liveRows.find((r) => Math.abs(r.v - k.v) < 0.2 * Math.max(k.size, r.size) && r.items.some((n) => k.u0 > n.u0 && k.u0 - n.u1 < 1.5 * k.size));
      if (row) row.items.push(k);
    }

    // c. Segmen: pecah baris di celah lebar, garis tegak, atau batas sel.
    const segs = [];
    for (const row of liveRows) {
      row.items.sort((a, b) => a.u0 - b.u0);
      const verts = walls.filter((w) => !w.h && w.b[1] < row.v - 0.2 * row.size && w.b[3] > row.v - 0.5 * row.size);
      const rowSegs = [];
      let seg = null;
      for (const k of row.items) {
        if (k.blank) {
          // Spasi yang digambar sendiri: bagian dari segmen bila memang menyambung.
          if (seg && k.u0 - seg.u1 < 1.2 * k.size) {
            seg.parts.push(k);
            seg.blankTo = Math.max(seg.blankTo ?? seg.u1, k.u1);
          }
          continue;
        }
        const gap = seg ? k.u0 - Math.max(seg.u1, seg.blankTo ?? -Infinity) : 0;
        const real = seg ? k.u0 - seg.u1 : 0;
        const wall = seg && real > 0 && verts.some((w) => w.b[0] > seg.u1 - 1 && w.b[2] < k.u0 + 1);
        const other = seg && seg.block && k.block && seg.block.id !== k.block.id;
        const limit = 1.8 * Math.max(Math.min(k.size, seg?.size ?? k.size), 4);
        if (!seg || wall || other || gap > limit || real > limit * 1.6 || (gap < -0.8 * k.size)) {
          seg = { parts: [k], u0: k.u0, u1: k.u1, v: row.v, block: k.block, angle, row, size: k.size };
          rowSegs.push(seg);
        } else {
          seg.parts.push(k);
          seg.u1 = Math.max(seg.u1, k.u1);
          seg.block ||= k.block;
        }
      }
      rowSegs.forEach(finishSegment);
      row.segs = rowSegs;
    }
    liveRows.forEach((row, i) => {
      row.segs = row.segs.flatMap((s) => splitLabel(s, liveRows.slice(i + 1, i + 8)));
      segs.push(...row.segs);
    });
    attachDecorations(segs, rules);
    groups.push({ angle, cos, sin, segs: segs.filter((s) => s.units.length), walls });
  }
  return groups;
}

function blockOfOp(op, structure) {
  for (let i = op.marks.length - 1; i >= 0; i--) {
    const m = op.marks[i];
    if (m.mcid >= 0) return structure.block(m.container.structParents, m.mcid);
  }
  return null;
}

/** Huruf segmen menjadi unit teks; celah tanpa huruf spasi mendapat spasi buatan. Spasi di ujung dipisah ke `tail`. */
function finishSegment(s) {
  const chars = s.parts.flatMap((k) => k.chars).sort((a, b) => a.pu - b.pu || a.seq - b.seq);
  const units = [];
  let prev = null;
  for (const c of chars) {
    if (prev && !isSpace(prev.u) && !isSpace(c.u)) {
      const gap = c.pu - (prev.pu + prev.adv);
      if (gap > 0.19 * Math.min(c.size, prev.size)) units.push({ t: ' ', c: null, x: prev.pu + prev.adv, like: prev });
    }
    if (c.u || c.adv) units.push({ t: c.u || '', c, x: c.pu });
    prev = c;
  }
  s.head = [];
  s.tail = [];
  while (units.length && isSpace(units[0].t)) s.head.push(units.shift());
  while (units.length && isSpace(units[units.length - 1].t)) s.tail.unshift(units.pop());
  s.units = units;
  if (!units.length) return;
  const solid = units.filter((u) => u.c && !isSpace(u.t));
  s.size = median(solid.map((u) => u.c.size), s.size);
  s.u0 = units[0].x;
  const last = units[units.length - 1];
  s.u1 = last.c ? last.c.pu + last.c.adv - (last.c.extra > 0 ? last.c.extra * last.c.op.st.th * last.c.op.perText : 0) : s.u1;
  s.bold = solid.every((u) => u.c.font?.bold) ? 1 : solid.some((u) => u.c.font?.bold) ? 0 : -1;
}

/**
 * "Menimbang : a. bahwa …", "Alamat : Jalan …": isi di belakang titik dua dipisah dari labelnya bila baris di bawahnya mulai tepat di
 * bawah isi itu (atau di bawah nomor butirnya). Tanpa itu, baris pertama isinya tidak dikenali sebagai awal paragraf di bawahnya.
 */
function splitLabel(seg, below) {
  const words = [];
  seg.units.forEach((u, i) => {
    if (isSpace(u.t)) return;
    if (i && !isSpace(seg.units[i - 1].t)) words[words.length - 1].text += u.t;
    else words.push({ text: u.t, at: i, x: u.x });
  });
  const colon = words.slice(0, 6).findIndex((w) => /:$/.test(w.text));
  const first = words[colon + 1];
  if (colon < 0 || !first || words.slice(0, colon + 1).map((w) => w.text).join(' ').length > 42) return [seg];
  const starts = MARKER_RE.test(first.text) && words[colon + 2] ? [first.x, words[colon + 2].x] : [first.x];
  const next = below.filter((r) => r.v - seg.v > 0.5 * seg.size && r.v - seg.v < 1.9 * seg.size)
    .map((r) => r.segs.find((o) => o.units.length && o.u1 > seg.u0 && o.u0 < seg.u1)).find(Boolean);
  if (!next || Math.min(next.size, seg.size) < 0.82 * Math.max(next.size, seg.size) || !starts.some((x) => Math.abs(next.u0 - x) < 0.35 * seg.size)) return [seg];
  const chars = seg.parts.flatMap((k) => k.chars).sort((a, b) => a.pu - b.pu || a.seq - b.seq);
  const cut = chars.indexOf(seg.units[first.at].c);
  if (cut < 1) return [seg];
  const halves = [chars.slice(0, cut), chars.slice(cut)].map((part) => ({ ...seg, parts: [{ chars: part }], blankTo: undefined }));
  halves.forEach(finishSegment);
  return halves.every((s) => s.units.length) ? halves : [seg];
}

/** Garis tipis tepat di bawah (atau di tengah) huruf dan tidak lebih lebar dari barisnya = garis bawah/coret milik teks. */
function attachDecorations(segs, rules) {
  for (const { r, b, h } of rules) {
    if (!h || !r.simple) continue;
    const v = (b[1] + b[3]) / 2;
    for (const s of segs) {
      if (!s.units.length || b[3] - b[1] + r.pad * 2 > 0.16 * s.size + 0.3) continue;
      const below = v - s.v;
      const kind = below > -0.02 * s.size && below < 0.3 * s.size ? 'underline' : below < -0.15 * s.size && below > -0.5 * s.size ? 'strike' : null;
      const tol = 0.12 * s.size + 0.6;
      const tailEnd = s.tail.length ? Math.max(...s.tail.filter((u) => u.c).map((u) => u.c.pu + u.c.adv), s.u1) : s.u1;
      if (!kind || b[0] < s.u0 - tol || b[2] > Math.max(s.u1, tailEnd) + tol) continue;
      const deco = { rule: r, kind, offset: below / s.size, thick: (b[3] - b[1] + r.pad * 2) / s.size };
      (s.decos ||= []).push(deco);
      r.taken = true;
      for (const u of s.units) {
        const x0 = u.x;
        const x1 = u.c ? u.c.pu + u.c.adv : x0 + 0.2 * s.size;
        if (Math.min(x1, b[2]) - Math.max(x0, b[0]) > 0.6 * (x1 - x0)) u[kind] = deco;
      }
      break;
    }
  }
}

const styleOf = (u) => {
  const c = u.c || u.like;
  const f = c.font;
  const cache = (c.op.styles ||= new Map());
  if (cache.has(c.color)) return cache.get(c.color);
  const style = {
    fontFamily: f?.family || 'Arial',
    fontSize: round(c.size, 100),
    bold: Boolean(f?.bold) || (c.op.st.tr === 2 && c.op.st.lw > 0),
    italic: Boolean(f?.italic) || Math.abs(c.m[0] * c.m[2] + c.m[1] * c.m[3]) > 0.12 * c.size * c.op.ux,
    color: c.color,
    originalPdfFont: f?.cleanName || '',
    fontMatchedExact: Boolean(f?.exact),
  };
  cache.set(c.color, style);
  return style;
};
const sameStyle = (a, b) =>
  a.fontFamily === b.fontFamily && Math.abs(a.fontSize - b.fontSize) < 0.06 && a.bold === b.bold && a.italic === b.italic && a.color === b.color;

const segText = (s) => s.units.map((u) => u.t).join('');

/** Pisahkan bulatan/nomor daftar dari awal segmen. */
function splitMarker(seg) {
  const gapAfter = (i) => (seg.units[i + 1] ? seg.units[i + 1].x - (seg.units[i].c ? seg.units[i].c.pu + seg.units[i].c.adv : seg.units[i].x) : 0);
  let k = -1;
  let text = '';
  for (let i = 0; i < Math.min(8, seg.units.length - 1); i++) {
    if (isSpace(seg.units[i].t)) break;
    text += seg.units[i].t;
    k = i;
  }
  if (k < 0 || !seg.units[k + 1] || !isSpace(seg.units[k + 1].t) || !MARKER_RE.test(text)) return;
  let n = k + 1;
  while (n < seg.units.length && isSpace(seg.units[n].t)) n++;
  if (n >= seg.units.length) return;
  const gap = seg.units[n].x - (seg.units[k].c.pu + seg.units[k].c.adv);
  const symbol = BULLETS.includes(text);
  if (!symbol && gap < 0.45 * seg.size) return;
  void gapAfter;
  seg.marker = { text, units: [...seg.head, ...seg.units.slice(0, n)], u0: seg.u0 };
  seg.units = seg.units.slice(n);
  seg.head = [];
  seg.u0 = seg.units[0].x;
}

const SPACELESS_RE = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;
const firstWordWidth = (s) => {
  let end = s.units.length - 1;
  for (let i = 0; i < s.units.length; i++) {
    if (isSpace(s.units[i].t)) {
      end = i - 1;
      break;
    }
  }
  const u = s.units[Math.max(0, end)];
  const width = (u.c ? u.c.pu + u.c.adv : u.x) - s.u0;
  // Aksara tanpa spasi antarkata boleh turun baris di tengah tulisannya.
  return SPACELESS_RE.test(s.units[0].t) ? Math.min(width, 4 * s.size) : width;
};

const LOWER_RE = /^[^\p{L}\p{N}]*[\p{Ll}\p{Lo}]/u;
const UPPER_RE = /^[^\p{L}\p{N}]*\p{Lu}/u;
const LABEL_RE = /^[^\s:][^:]{0,40}?\s*:(\s|$)/;
/** Titik-titik sampai ujung baris, di daftar isi dan isian: tepi kanannya sama karena dibuat rata, bukan karena kalimatnya penuh. */
const LEADER_RE = /(?:[._\u00b7\u2026]\s?){5,}\s*\S{0,10}$/u;
/** Isi sel angka: jumlah, harga, persen, atau ukuran bersatuan. */
const AMOUNT_RE = /^(?:Rp\.?\s*|[$\u20ac\u00a3]\s*)?[\d(+-][\d.,:/%)-]*(?:\s\p{L}{1,6}\.?)?$/u;
const besideAmount = (line) => line.row.live.some((o) => o !== line && AMOUNT_RE.test(segText(o).trim()));
/** Baris yang lazim berdiri sendiri di surat dan laporan: "di tempat", "pos-el: …", "(dalam ribuan rupiah)", alamat pos-el atau situs. */
const STANDING_RE = /^(?:di[\s-]+tempat|di\s*[-\u2013]|\([^()]*\)|[^\s:]+\s?:\s.*|\S+@\S+|(?:https?:\/\/|www\.)\S+)$/iu;
/** Nama orang, nama lembaga, atau judul: setiap katanya diawali huruf besar dan tidak ditutup tanda baca. */
const isHeading = (text) => {
  const words = text.trim().split(/\s+/).filter((w) => /\p{L}/u.test(w));
  return words.length > 1 && !/[.,:;!?-]$/.test(text.trim()) && words.every((w) => UPPER_RE.test(w) || /^(?:dan|bin|binti|di|of|and)$/.test(w));
};
/** Jenis nomor atau tanda yang diketik di awal baris: "1." sejenis dengan "2.", "a)" dengan "b)". */
const markerKind = (text) => {
  const head = /^\S+(?=\s)/.exec(text)?.[0] || '';
  return MARKER_RE.test(head) ? head.replace(/\d+/, '0').replace(/[a-z]+/i, 'a') : '';
};

/**
 * Banyaknya kata awal yang sama di kedua baris, angka apa pun dianggap sama: "Pasal 1 …" dan "Pasal 2 …".
 * Kalimat yang diulang persis sama bukan daftar, melainkan teks pengisi yang turun baris.
 */
const alikeStart = (a, b) => {
  const [x, y] = [a, b].map((t) => t.replace(/\d[\d.,]*/g, '0').split(/\s+/));
  if (a === b && x.length > 3) return 0;
  const n = x.findIndex((w, i) => w !== y[i]);
  return n < 0 ? x.length + 1 : n;
};

/**
 * Ganti baris di antara baris-baris segrup: 'soft' bila kalimatnya bersambung dan turun baris sendiri, selain itu 'hard'.
 *
 * Baris yang berdiri sendiri (nama dan NIP, butir daftar, judul) tidak boleh bergeser saat tetangganya disunting. Karena itu
 * ganti baris baru dianggap lunak bila barisnya penuh dan buktinya cukup. Buktinya dijumlahkan sebagai logaritma peluang: letak
 * ujung baris, huruf di kedua sisi ganti baris, kolom lain di baris yang sama, isi tulisannya, dan ganti baris lain di dekatnya.
 */
function judgeBreaks(lines, { group, list, margin, marker, tagged, manyCols }) {
  if (lines.length < 2) return [];
  const size = median(lines.map((l) => l.size), 10);
  const align = detectAlign(lines);
  const loose = align === 'center' || align === 'right';
  const left = Math.min(...lines.map((l) => l.u0));
  const extent = lines.map((l) => (loose ? l.u1 - l.u0 : l.u1 - left));
  const widest = Math.max(...extent);
  const need = lines.slice(1).map((l) => firstWordWidth(l) + 0.2 * size);
  const text = lines.map(segText);
  const kinds = text.map(markerKind);
  if (marker) kinds[0] = markerKind(`${marker.text} `);
  // "Nama", lalu ": Andi" atau ":" dan "Andi" di segmen berikutnya, tetap satu baris berlabel.
  const headed = [];
  const labels = lines.map((l, i) => {
    const row = l.row.live.map(segText);
    const at = l.row.live.indexOf(l);
    let k = at;
    while (k > 0 && (row[k][0] === ':' || /:$/.test(row[k - 1]))) k--;
    headed[i] = k < at;
    return LABEL_RE.test(row.slice(k).join(' '));
  });
  const breaks = need.map((w, i) => {
    // Tanda hubung di ujung baris yang disambung huruf kecil: katanya pasti berlanjut.
    if (/\p{L}[-\u2010\u00ad]$/u.test(text[i]) && /^\p{Ll}/u.test(text[i + 1])) return 'soft';
    if (extent[i] + w <= widest - 0.2 * size) return 'hard';
    // "ayat / (1) dikenakan …" di dalam butir (3) adalah rujukan, bukan butir baru: letaknya di badan butir, bukan di bawah nomornya.
    const inside = marker && lines[i + 1].u0 > marker.u0 + 0.6 * size;
    if (kinds[i + 1] && kinds.some((k, j) => j !== i + 1 && !(inside && j === 0) && k === kinds[i + 1])) return 'hard';
    if (LEADER_RE.test(text[i]) || LEADER_RE.test(text[i + 1])) return 'hard';
    if (besideAmount(lines[i]) && besideAmount(lines[i + 1])) return 'hard'; // baris faktur atau tabel tanpa garis
    return labels[i] && labels[i + 1] ? 'hard' : null;
  });

  // Tepi kolom: dari baris lain yang mulai di tempat yang sama, atau dari ruang sampai benda di sampingnya.
  const mates = loose || manyCols || lines.length > 2 ? []
    : list.filter((o) => !lines.includes(o) && Math.abs(o.size - size) < 0.1 * size && lines.some((l) => Math.abs(o.u0 - l.u0) < 2.5));
  const column = Math.max(0, ...mates.map((o) => o.u1 - left));
  const space = Math.min(...lines.map((l) => {
    let [a, b] = [group.edges[0] + margin, group.edges[1] - margin];
    const around = [
      ...l.row.segs.filter((o) => o.units.length && !lines.includes(o)).map((o) => [o.u0, o.u1]),
      ...group.walls.filter((w) => !w.h && w.b[1] < l.v - 0.2 * l.size && w.b[3] > l.v - 0.5 * l.size).map((w) => [w.b[0], w.b[2]]),
    ];
    for (const [x0, x1] of around) {
      if (x0 >= l.u1 - 0.5) b = Math.min(b, x0);
      if (x1 <= l.u0 + 0.5) a = Math.max(a, x1);
    }
    return align === 'center' ? Math.min(2 * b - l.u0 - l.u1, l.u0 + l.u1 - 2 * a) : align === 'right' ? l.u1 - a : b - left;
  }));
  // Bukti bahwa baris berakhir di tepi kolomnya, bukan kebetulan sepanjang itu.
  const fills = (i, edge) => -Math.log(Math.min(1, (!loose && Math.abs(edge - extent[i]) < 0.04 * size ? 0.1 * size : need[i] + 0.2 * size) / edge));

  for (let from = 0; from < breaks.length; from++) {
    if (breaks[from] === 'hard') continue;
    let to = from;
    while (to < breaks.length && breaks[to] !== 'hard') to++;
    const run = text.slice(from, to + 1);
    const cased = /\p{Ll}/u.test(run.join(''));
    const opened = Boolean(kinds[from]) || !LOWER_RE.test(run[0]);
    const top = extent.indexOf(Math.max(...extent.slice(from, to)), from);
    // Baris terpanjang tidak punya pembanding; bila kalimatnya memang bersambung, baris terpanjang kedua yang menjadi buktinya.
    const others = extent.slice(from, to).map((_, j) => from + j).filter((j) => j !== top);
    const second = others.some((j) => LOWER_RE.test(text[j + 1]) && !STANDING_RE.test(text[j + 1])) ? others.reduce((a, b) => (extent[b] > extent[a] ? b : a)) : -1;
    const proof = [];
    for (let i = from; i < to; i++) {
      let v = 0;
      if (i !== top) v = fills(i, widest);
      else if (second >= 0) v = fills(second, widest);
      else if (column > extent[i] - 0.04 * size) v = column - extent[i] > need[i] + 0.2 * size ? -6 : fills(i, column);
      else if (extent[i] + need[i] > 0.9 * space) v = -Math.log(Math.min(1, need[i] / space + 0.1));
      const lower = LOWER_RE.test(text[i + 1]);
      if (!lower) v -= cased ? 1.5 : 1;
      else if (opened) v += 2.5;
      if (lower && isHeading(text[i])) v -= /\p{Ll}/u.test(text[i]) ? 3 : 5; // nama di atas jabatannya, judul di atas keterangannya
      if (STANDING_RE.test(text[i + 1])) v -= 4;
      if (headed[i + 1]) v -= 3.5; // nilai yang punya labelnya sendiri di kirinya
      if (/[:;]$/.test(text[i])) v -= 3;
      else if (!lower && /[.!?]["')\]”’]*$/.test(text[i])) v -= 2;
      v -= 3.5 * Math.min(alikeStart(text[i], text[i + 1]), 2); // baris berpola sama, misalnya daftar
      const [here, next] = [lines[i].row.live.length > 1, lines[i + 1].row.live.length > 1];
      if (here && !next) v += 2; // sisa isi sel di bawah baris tabelnya
      else if (next && !here && !lower && besideAmount(lines[i + 1])) v -= 3.5; // baris tabel berikutnya
      proof.push(v);
    }
    const words = cased ? run.flatMap((t) => t.split(/\s+/).slice(1)) : [];
    // Di dalam butir bernomor, baris tanpa nomor adalah sambungannya, juga bila isinya nama peraturan yang serba huruf besar.
    // Begitu pula baris tanpa label di bawah "Alamat : …" yang sudah penuh.
    const owned = Boolean(marker) || (labels[from] && !labels[from + 1] && extent[from] + need[from] > 0.9 * space);
    const prose = clamp(words.filter((w) => LOWER_RE.test(w)).length - 0.5 * words.filter((w) => UPPER_RE.test(w)).length, owned ? 0 : -3, 3) + (tagged || owned ? 2.5 : 0);
    const sum = proof.reduce((a, b) => a + b, 0);
    for (let i = from; i < to; i++) {
      const own = proof[i - from];
      breaks[i] ||= own + clamp(sum - own, -2, 2) + prose > 2 ? 'soft' : 'hard';
    }
    from = to;
  }
  return breaks;
}

function groupParagraphs(group, pageIndex) {
  const { segs, walls } = group;
  for (const row of new Set(segs.map((s) => s.row))) {
    // Nomor/bulatan yang berdiri sebagai segmen sendiri di kiri isinya.
    const live = row.segs.filter((s) => s.units.length);
    for (let i = 0; i + 1 < live.length; i++) {
      const [a, b] = [live[i], live[i + 1]];
      const text = segText(a);
      if (!MARKER_RE.test(text) || b.u0 - a.u1 > 4.5 * b.size) continue;
      if (a.block && b.block && a.block.id !== b.block.id && a.block.tag !== 'Lbl' && a.block.tag !== 'LI') continue;
      if (walls.some((w) => !w.h && !w.area && w.b[0] > a.u1 - 1 && w.b[2] < b.u0 + 1 && w.b[1] < row.v && w.b[3] > row.v - 0.5 * a.size)) continue;
      b.marker = { text, units: [...a.head, ...a.units, ...a.tail], u0: a.u0 };
      a.gone = true;
    }
    row.live = live.filter((s) => !s.gone);
  }
  const list = segs.filter((s) => !s.gone);
  for (const s of list) if (!s.marker) splitMarker(s);

  const pageRight = Math.max(...list.map((s) => s.u1), 0);
  const pageLeft = Math.min(...list.map((s) => s.u0), Infinity);
  list.sort((a, b) => a.v - b.v || a.u0 - b.u0);
  const paras = [];
  for (const s of list) {
    let best = null;
    if (!s.marker) {
      for (let pi = paras.length - 1; pi >= 0 && pi > paras.length - 60; pi--) {
        const p = paras[pi];
        const l = p.lines[p.lines.length - 1];
        const size = Math.max(s.size, l.size);
        const dv = s.v - l.v;
        if (dv < 0.5 * size || dv > 3.2 * size) continue;
        const both = Boolean(s.block && l.block);
        if (both && s.block.id !== l.block.id) continue;
        if (!both && (s.block || l.block) && dv > 1.6 * size) continue;
        if (Math.min(s.size, l.size) / size < 0.82) continue;
        if (dv > (both ? 3.2 : 1.9) * size) continue;
        if (p.leading && Math.abs(dv - p.leading) > (both ? 0.6 : 0.14) * size) continue;
        if (Math.min(s.u1, p.u1) - Math.max(s.u0, p.u0) <= 0) continue;
        if (!both && s.bold * l.bold === -1) continue;
        const cut = walls.some(
          (w) => w.h && !w.r?.taken && w.b[1] > l.v + 0.02 * size && w.b[3] < s.v - 0.55 * size && Math.min(w.b[2], s.u1, l.u1) - Math.max(w.b[0], s.u0, l.u0) > 0
        );
        if (cut) continue;
        const left = Math.abs(s.u0 - l.u0) < 0.5 * size || (p.lines.length > 1 && Math.abs(s.u0 - p.bodyLeft) < 0.5 * size);
        const right = Math.abs(s.u1 - l.u1) < 0.4 * size;
        const center = Math.abs(s.u0 + s.u1 - l.u0 - l.u1) < 0.8 * size;
        const indent = p.lines.length === 1 && l.u0 - s.u0 > 0 && l.u0 - s.u0 < 7 * size;
        const hanging = p.lines.length === 1 && p.marker && s.u0 >= p.marker.u0 - 1 && s.u0 - l.u0 < 4 * size;
        if (!(left || right || center || indent || hanging || both)) continue;
        if (!both && p.lines.length > 1 && s.u0 - p.bodyLeft > 0.8 * size && !center && !right) continue;
        if (!best || dv < best.dv) best = { p, dv, both };
      }
    }
    if (best) {
      const { p, dv } = best;
      p.lines.push(s);
      p.leading = p.leading ? (p.leading * (p.lines.length - 2) + dv) / (p.lines.length - 1) : dv;
      p.bodyLeft = Math.min(...p.lines.slice(1).map((l) => l.u0));
      p.u0 = Math.min(p.u0, s.u0);
      p.u1 = Math.max(p.u1, s.u1);
    } else paras.push({ lines: [s], marker: s.marker, u0: s.u0, u1: s.u1, bodyLeft: s.u0, leading: 0 });
  }

  const out = [];
  for (const p of paras) {
    const { lines } = p;
    const tagged = lines.length > 1 && lines.every((l) => l.block);
    const manyCols = lines.length > 1 && lines.filter((l) => l.row.live.length > 1).length >= lines.length / 2;
    const breaks = judgeBreaks(lines, { group, list, margin: clamp(pageLeft - group.edges[0], 14, 72), marker: p.marker, tagged, manyCols });
    const keep = tagged || (!manyCols && !breaks.includes('soft') && lines.length <= 8);
    let from = 0;
    for (let i = 0; i < lines.length; i++) {
      const last = i === lines.length - 1;
      if (!last && !(breaks[i] === 'hard' && !keep)) continue;
      const part = lines.slice(from, i + 1);
      out.push(makeParagraph(group, part, breaks.slice(from, i), from === 0 ? p.marker : null, { pageLeft, pageRight, list }));
      from = i + 1;
    }
  }
  out.sort((a, b) => a.firstSeq - b.firstSeq);
  for (const p of out) p.pageIndex = pageIndex;
  return out;
}

function detectAlign(lines) {
  if (lines.length < 2) return 'left';
  const size = lines[0].size;
  const spread = (f, l = lines) => Math.max(...l.map(f)) - Math.min(...l.map(f));
  const body = lines.slice(1);
  const left = spread((l) => l.u0) < 0.35 * size || (body.length > 1 && spread((l) => l.u0, body) < 0.35 * size);
  const right = spread((l) => l.u1) < 0.2 * size;
  const center = spread((l) => l.u0 + l.u1) < 0.5 * size;
  const full = lines.slice(0, -1);
  if (left) {
    const reach = lines.length > 2 && spread((l) => l.u1, full) < 0.12 * size && lines[lines.length - 1].u1 <= full[0].u1 + 0.12 * size;
    return reach ? 'justify' : 'left';
  }
  if (center) return 'center';
  return right ? 'right' : 'left';
}

const KEEP_HYPHEN = /(^|[^\p{L}])(non|anti|pasca|semi|multi|pra|sub|eks|ex|ke|se|e|co|re|self|well|antar|maha|ber|di|per)$/iu;
/** Tanda hubung di ujung baris: pemenggalan suku kata (dibuang) atau bagian kata seperti "buku-buku" (dipertahankan)? */
function isSyllableBreak(prevText, nextText) {
  const before = /(\p{L}+)-$/u.exec(prevText)?.[1];
  const after = /^(\p{Ll}+)/u.exec(nextText)?.[1];
  if (!before || !after || before.length < 2) return false;
  if (KEEP_HYPHEN.test(before)) return false;
  // Kata ulang: "berjalan-jalan", "anak-anak", "buku-bukunya".
  const stem = after.slice(0, 3).toLowerCase();
  if (before.toLowerCase().includes(stem)) return false;
  return true;
}

/** Unit teks yang gayanya sama menjadi satu run. */
function runsOf(units, baseOf) {
  const runs = [];
  let style = null;
  for (const u of units) {
    const base = baseOf(u);
    const underline = Boolean(u.underline) || (u.c === null && Boolean(runs[runs.length - 1]?.underline) && !u.brk);
    const same = style && (u.t === '\n' || (sameStyle(style, base) && style.underline === underline) || (isSpace(u.t) && u.brk));
    if (!same) {
      style = { text: '', ...base, underline };
      runs.push(style);
    }
    style.text += u.t;
    u.style = style;
  }
  return runs;
}

function makeParagraph(group, segs, breaks, marker, ctx) {
  const size = segs[0].size;
  let align = detectAlign(segs);
  const u0 = Math.min(...segs.map((s) => s.u0));
  const u1 = Math.max(...segs.map((s) => s.u1));
  if (align === 'left' && segs.length === 2 && breaks[0] === 'soft') {
    // Dua baris saja belum memperlihatkan rata kanan-kiri; tepi kanan yang persis sama dengan baris-baris panjang lain memperlihatkannya.
    const twins = ctx.list.filter((o) => !segs.includes(o) && Math.abs(o.u1 - segs[0].u1) < 0.05 * size && o.u1 - o.u0 > 10 * size && Math.abs(o.size - size) < 0.1 * size);
    if (twins.length > 1) align = 'justify';
  }
  if (segs.length === 1 && !marker) {
    const [s] = segs;
    const inRow = s.row.live.length;
    const stacked = ctx.list.filter((o) => o !== s && Math.abs(o.v - s.v) < 5 * size && o.v !== s.v && Math.abs(o.u1 - s.u1) < 0.4 && Math.abs(o.u0 - s.u0) > 2);
    const wide = ctx.pageRight - ctx.pageLeft;
    if (inRow > 1 && stacked.length) align = 'right';
    else if (inRow === 1 && s.u0 - ctx.pageLeft > 2 * size && Math.abs(s.u0 + s.u1 - group.edges[0] - group.edges[1]) < 0.6 * size && s.u1 - s.u0 < wide * 0.9) align = 'center';
  }
  const dists = segs.slice(1).map((s, i) => s.v - segs[i].v);
  const leading = median(dists, 0);
  const lineHeight = leading ? round(leading / size, 1000) : 1.2;
  const lines = segs.map((s, i) => {
    const line = { units: s.units, v: s.v, u0: s.u0, u1: s.u1, seg: s, brk: breaks[i] || null, extra: [...s.head, ...s.tail], decos: s.decos || [], size: s.size };
    return line;
  });
  // Urutan unit paragraf: spasi untuk ganti baris lunak, "\n" untuk ganti baris keras.
  const units = [];
  lines.forEach((line, i) => {
    line.first = units.length;
    let body = line.units;
    if (line.brk === 'soft') {
      const last = body[body.length - 1];
      const nextText = lines[i + 1].units.slice(0, 12).map((u) => u.t).join('');
      const text = body.slice(-20).map((u) => u.t).join('');
      const soft = last.t === '\u00ad';
      const hyphen = last.t === '-' || last.t === '\u2010';
      if (soft || (hyphen && isSyllableBreak(text.replace(/\u2010$/, '-'), nextText))) {
        body = body.slice(0, -1);
        line.dropped = last;
      } else if (hyphen && /\p{L}-$/u.test(text.replace(/\u2010$/, '-')) && /^\p{L}/u.test(nextText)) line.tight = true;
      if (/[\u3000-\u9fff\uac00-\ud7af\uff00-\uffef]$/.test(text) && /^[\u3000-\u9fff\uff00-\uffef]/.test(nextText)) line.tight = true;
    }
    for (const u of body) {
      u.line = i;
      units.push(u);
    }
    if (line.brk) {
      const like = line.units[line.units.length - 1];
      if (line.brk === 'hard') units.push({ t: '\n', c: null, like: like.c || like.like, line: i, brk: true });
      else if (!line.dropped && !line.tight) units.push({ t: ' ', c: null, like: like.c || like.like, line: i, brk: true });
    }
    line.end = units.length;
  });
  const text = units.map((u) => u.t).join('');
  const runs = runsOf(units, styleOf);
  const top = segs[0].v - ASCENT * size;
  const bottom = segs[segs.length - 1].v + DESCENT * size;
  const all = [...units.filter((u) => u.c).map((u) => u.c)];
  const firstSeq = Math.min(...all.map((c) => c.seq));
  // Bentuk huruf yang tidak dilalui gambar apa pun tidak memotong apa-apa: tulisan itu tampak dengan warnanya sendiri
  // (atau tak tampak pada mode 7) dan disunting seperti tulisan biasa.
  const clips = new Set(all.map((c) => (c.op.st.tr >= 4 && c.op.textClip?.paints.length ? c.op.textClip : null)));
  const bodyLeft = segs.length > 1 ? Math.min(...segs.slice(1).map((s) => s.u0)) : u0;
  return {
    group, lines, units, text, runs, align, lineHeight, leading, size, marker, u0, u1, v0: top, v1: bottom, firstSeq,
    indent: align === 'left' || align === 'justify' ? round(segs[0].u0 - u0, 1000) : 0,
    bodyIndent: align === 'left' || align === 'justify' ? round(bodyLeft - u0, 1000) : 0,
    clip: [...clips][0], // bentuk hurufnya memotong gambar atau warna yang digambar sesudahnya
    locked: RTL_RE.test(text) ? 'Teks berarah kanan-ke-kiri belum bisa disunting langsung.'
      : clips.size > 1 ? 'Tulisan ini diwarnai sepotong-sepotong lewat bentuk hurufnya, jadi belum bisa disunting langsung.' : null,
  };
}

const ASCENT = 0.88;
const DESCENT = 0.22;

/** Kotak paragraf (kerangka miring) → kotak norm tanpa rotasi + sudut, seperti CSS `rotate()` pada titik tengah. */
function frameToNorm(bounds, origin, angle, w, h) {
  const rad = (angle * Math.PI) / 180;
  const cx = origin[0] + (Math.cos(rad) * w) / 2 - (Math.sin(rad) * h) / 2;
  const cy = origin[1] + (Math.sin(rad) * w) / 2 + (Math.cos(rad) * h) / 2;
  const W = Math.max(1, bounds[2] - bounds[0]);
  const H = Math.max(1, bounds[3] - bounds[1]);
  return {
    xNorm: round((cx - w / 2 - bounds[0]) / W, 1e6), yNorm: round((cy - h / 2 - bounds[1]) / H, 1e6), wNorm: round(w / W, 1e6), hNorm: round(h / H, 1e6),
  };
}

const normAngle = (a) => {
  let v = round(((a % 360) + 360) % 360, 100);
  if (v >= 360) v = 0;
  return v;
};

/** Tepi kiri dan kanan halaman menurut arah tulisan. */
const pageEdges = ({ cos, sin }, [x0, y0, x1, y1]) => {
  const along = [[x0, y0], [x1, y0], [x1, y1], [x0, y1]].map(([x, y]) => x * cos + y * sin);
  return [Math.min(...along), Math.max(...along)];
};

/** Semua paragraf sebuah halaman. Nomor urut + sidik isi: id lama tidak akan menunjuk paragraf lain bila file berubah. */
function buildParagraphs(doc, model, pageIndex) {
  const { bounds } = model;
  const groups = buildSegments(model, model.chars, doc.structure);
  const paras = [];
  for (const g of groups) {
    g.edges = pageEdges(g, bounds);
    paras.push(...groupParagraphs(g, pageIndex));
  }
  paras.sort((a, b) => a.firstSeq - b.firstSeq);
  paras.forEach((p, i) => {
    locateParagraph(p, bounds);
    const print = crypto.createHash('sha1').update(`${p.text}|${Math.round(p.origin[0])}|${Math.round(p.origin[1])}`).digest('hex').slice(0, 8);
    p.id = `p${pageIndex}-t${i}-${print}`;
  });
  model.paragraphs = paras;
  return paras;
}

function locateParagraph(p, bounds) {
  const { cos, sin, angle } = p.group;
  p.origin = [p.u0 * cos - p.v0 * sin, p.u0 * sin + p.v0 * cos];
  p.box = frameToNorm(bounds, p.origin, angle, p.u1 - p.u0, p.v1 - p.v0);
}

function describeParagraph(p) {
  const out = {
    id: p.id,
    ...p.box,
    rotation: normAngle(p.group.angle),
    align: p.align,
    lineHeight: p.lineHeight,
    runs: p.runs.map(({ text, fontFamily, fontSize, bold, italic, underline, color, originalPdfFont, fontMatchedExact }) => ({
      text, fontFamily, fontSize, bold, italic, underline, color, originalPdfFont, fontMatchedExact,
    })),
  };
  if (p.marker) out.listMarker = p.marker.text;
  if (p.locked) out.locked = p.locked;
  if (p.scan) out.scan = true;
  return out;
}

// ============================================================================
// 7b. TULISAN DI GAMBAR PINDAIAN
//
// Lapisan OCR memberi kata dan letaknya; font, ukuran, warna, dan garis dasarnya dibaca dari gambar.
// Paragraf pindaian berbentuk sama dengan paragraf biasa, ditambah:
//   para.scan   { style, fit: peregangan mendatar font pengganti, gap: jarak antarkata, reads: tinta tiap baris (dibaca saat disunting) }
//   line.words  [{ units, text, u0, u1, marker, written }] dengan letak menurut tintanya
//
// Di file hasilnya, kata pengganti berada di dalam tanda /PSPTulis. Saat file itu dibuka lagi, kata-kata itu tetap dihitung
// sebagai bagian paragraf pindaiannya, bersama gaya yang dulu dipilih, jadi paragrafnya tidak terbelah.
// ============================================================================
const SCAN_SCALE = 200 / 72;
const SCAN_PIXELS = 16e6;
const WRITTEN_TAG = 'PSPTulis';
const isWritten = (mark) => mark.tag === WRITTEN_TAG;
/** Huruf milik paragraf pindaian: lapisan OCR yang tidak tampak, atau kata pengganti yang menyatu dengannya. */
const inScan = (c) => Boolean(c.hidden || c.joined);
const isPatch = (entry) => Boolean(entry.xo && !isNull(entry.xo.get(SCAN_PATCH_KEY)));

/** Gaya paragraf pindaian dicatat di tanda kata penggantinya, supaya suntingan berikutnya memakai gaya yang sama. */
const writeLook = ({ style, fit }) => {
  const look = [style.fontFamily, style.fontSize, style.bold ? 1 : 0, style.italic ? 1 : 0, style.color, round(fit, 1000)].join('|');
  return /^[\x20-\x7e]+$/.test(look) && !/[()\\]/.test(look) ? `/${WRITTEN_TAG} <</Gaya (${look})>> BDC` : `/${WRITTEN_TAG} BMC`;
};
function readLook(op) {
  const note = op.marks.findLast(isWritten)?.props;
  const value = note instanceof Map ? note.get('Gaya') : null;
  if (!(value instanceof Str)) return null;
  const [fontFamily, size, bold, italic, color, fit] = Buffer.from(value.b).toString('latin1').split('|');
  const [fontSize, stretch] = [Number(size), Number(fit)];
  if (!(fontSize > 0) || !(stretch > 0) || !/^#[0-9a-f]{6}$/i.test(color) || !scanText.candidateFamilies().includes(fontFamily)) return null;
  return { fontFamily, fontSize, bold: bold === '1', italic: italic === '1', color, fit: stretch };
}

const charsOf = (p) => [...(p.marker?.units || []), ...p.lines.flatMap((l) => [...l.units, ...l.extra])].flatMap((u) => (u.c ? [u.c] : []));

/** Paragraf dari huruf-huruf paragraf pindaian, hanya menurut letaknya. */
function scanParagraphs(model, pageIndex) {
  const rules = model.rules.filter((r) => r.owner.written);
  return buildSegments({ rules, areas: [] }, model.chars, NO_STRUCTURE, true).filter((g) => g.segs.length).flatMap((g) => {
    g.edges = pageEdges(g, model.bounds);
    return groupParagraphs(g, pageIndex);
  });
}

/** Kata pengganti menyatu dengan paragraf pindaiannya. Paragraf yang seluruhnya sudah ditulis ulang adalah teks biasa. */
function joinWritten(model, pageIndex) {
  const written = model.chars.filter((c) => c.ok && c.op.written && !c.hidden);
  if (!written.length) return;
  for (const c of written) c.joined = true;
  for (const p of scanParagraphs(model, pageIndex)) {
    const chars = charsOf(p);
    if (chars.every((c) => c.joined)) for (const c of chars) c.joined = false;
  }
}

/** Huruf OCR menjadi paragraf, belum melihat gambarnya. Yang menumpuk di balik teks tampak bukan hasil pindai. */
function groupScans(model, pageIndex) {
  if (!model.chars.some((c) => c.ok && c.hidden)) return [];
  const cells = new Map();
  const cell = (x, y) => Math.floor(x / 12) * 100003 + Math.floor(y / 12);
  for (const c of model.chars) {
    if (!c.ok || inScan(c) || !c.size || isSpace(c.u)) continue;
    const key = cell(c.x + c.adv / 2, c.y - 0.3 * c.size);
    if (!cells.has(key)) cells.set(key, []);
    cells.get(key).push(c);
  }
  const isCovered = ({ c }) => {
    const [x, y] = [c.x + c.adv / 2, c.y - 0.3 * c.size];
    for (const a of [-12, 0, 12]) {
      for (const b of [-12, 0, 12]) {
        for (const o of cells.get(cell(x + a, y + b)) || []) {
          if (Math.abs(o.x + o.adv / 2 - x) < 0.5 * o.adv + 0.2 && Math.abs(o.y - 0.3 * o.size - y) < 0.4 * o.size) return true;
        }
      }
    }
    return false;
  };
  const paras = scanParagraphs(model, pageIndex).filter((p) => {
    const solid = p.units.filter((u) => u.c && !isSpace(u.t));
    return solid.filter(isCovered).length < 0.3 * solid.length;
  });
  paras.sort((a, b) => a.firstSeq - b.firstSeq);
  paras.forEach((p, i) => {
    const print = crypto.createHash('sha1').update(`${p.text}|${Math.round(p.u0)}|${Math.round(p.lines[0].v)}`).digest('hex').slice(0, 8);
    p.id = `p${pageIndex}-s${i}-${print}`;
    p.lines.forEach((line, k) => {
      line.words = [...(k === 0 && p.marker ? wordsOf(p.marker.units, true) : []), ...wordsOf(line.units, false)];
      for (const word of line.words) word.line = k;
    });
  });
  return paras;
}

function wordsOf(units, marker) {
  const words = [];
  let word = null;
  for (const u of units) {
    if (isSpace(u.t) || !u.c) {
      word = null;
      continue;
    }
    if (!word) words.push((word = { units: [], text: '', marker }));
    word.units.push(u);
    word.text += u.t;
  }
  for (const w of words) {
    const last = w.units[w.units.length - 1];
    Object.assign(w, { u0: w.units[0].x, u1: last.x + last.c.adv, written: w.units.every((u) => u.c.joined) });
  }
  return words;
}

const lettersIn = (text) => (text.match(/[\p{L}\p{N}]/gu) || []).length;
const niceSize = (size) => {
  const half = Math.round(size * 2) / 2;
  return Math.abs(half - size) < 0.025 * size ? half : round(size, 10);
};

/** Cocokkan paragraf OCR dengan tinta di gambar. Yang tidak punya tinta tidak bisa disunting dan tidak dikembalikan. */
function readScans(doc, model, page, paras) {
  const { mupdf } = doc;
  const { matcher } = doc.bank;
  const { bounds } = model;
  const corners = [[bounds[0], bounds[1]], [bounds[2], bounds[1]], [bounds[2], bounds[3]], [bounds[0], bounds[3]]];
  const out = [];
  for (const group of new Set(paras.map((p) => p.group))) {
    const box = boundsOf(corners.map(([x, y]) => [x * group.cos + y * group.sin, -x * group.sin + y * group.cos]));
    const scale = Math.min(SCAN_SCALE, Math.sqrt(SCAN_PIXELS / Math.max(1, (box[2] - box[0]) * (box[3] - box[1]))));
    const sheet = new scanText.ScanSheet(mupdf, page, group, box, scale);
    const inked = [];
    for (const para of paras) {
      if (para.group !== group) continue;
      const rows = para.lines.map((line) => scanText.readLine(sheet, { v: line.v, size: line.size, words: line.words }));
      const words = para.lines.flatMap((line, k) => line.words.map((word, index) => ({ word, index, read: rows[k] }))).filter((w) => w.read?.words[w.index]);
      const total = para.lines.reduce((a, line) => a + line.words.length, 0);
      if (!total || words.length < 0.6 * total) continue;
      const known = para.lines.flatMap((line) => line.words).filter((w) => w.written).map((w) => readLook(w.units[0].c.op)).find(Boolean);
      if (known) {
        const { fit, ...look } = known;
        settleScanStyle({ para, rows, along: fit * look.fontSize }, { ...look, originalPdfFont: '', fontMatchedExact: true }, matcher, bounds);
        out.push(para);
        continue;
      }
      const solid = words.filter(({ word }) => !word.marker && !word.written);
      const chosen = solid.filter(({ word }) => lettersIn(word.text) >= 2).sort((a, b) => lettersIn(b.word.text) - lettersIn(a.word.text)).slice(0, 4);
      inked.push({ para, rows, words, chosen: chosen.length ? chosen : [solid[0] || words[0]], weight: lettersIn(para.text) });
    }
    if (!inked.length) continue;
    const full = Math.max(...inked.flatMap((p) => p.words.map(({ read, index }) => read.words[index].deepest)));
    for (const p of inked) p.samples = p.chosen.map(({ word, index, read }) => scanText.sampleOf(read, index, word.text, full));

    // Satu halaman jarang memakai lebih dari beberapa font: disaring dulu dengan kata-kata terpanjang di halaman itu.
    const upright = scanText.candidateFamilies().flatMap((fontFamily) => [false, true].map((bold) => ({ fontFamily, bold, italic: false })));
    const variants = (families) => families.flatMap((fontFamily) => [[false, false], [true, false], [false, true], [true, true]].map(([bold, italic]) => ({ fontFamily, bold, italic })));
    const topFamilies = (samples, count) => [...new Set(matcher.rank(samples, upright).map((r) => r.style.fontFamily))].slice(0, count);
    const shortlist = topFamilies(inked.flatMap((p) => p.samples.slice(0, 2)).sort((a, b) => lettersIn(b.text) - lettersIn(a.text)).slice(0, 10), 4);
    if (!shortlist.length) shortlist.push('Arial');
    const styles = variants(shortlist);
    const votes = new Map(shortlist.map((family) => [family, 0]));
    for (const p of inked) {
      p.ranked = matcher.rank(p.samples, styles);
      // Judul atau stempel bisa memakai font yang sama sekali lain dari isi halamannya.
      if (!(p.ranked[0]?.score > 0.75)) {
        const wider = matcher.rank(p.samples, variants([...new Set([...shortlist, ...topFamilies(p.samples, 3)])]));
        if (wider[0]?.score > 0.7) p.ranked = wider;
      }
      for (const family of shortlist) votes.set(family, votes.get(family) + p.weight * (p.ranked.find((r) => r.style.fontFamily === family)?.score || 0));
    }
    const usual = shortlist.reduce((a, b) => (votes.get(b) > votes.get(a) ? b : a));
    for (const p of inked) {
      // Nilai yang nyaris seri memihak font bagian lain halaman ini, lebih-lebih bila tulisannya hanya beberapa huruf
      // atau semua nilainya rendah (biasanya karena katanya salah dibaca OCR).
      const own = p.ranked.find((r) => r.style.fontFamily === usual);
      const doubt = 0.04 + 0.09 * clamp((24 - p.weight) / 16, 0, 1) + 0.25 * clamp((0.7 - (p.ranked[0]?.score ?? 0)) / 0.3, 0, 1);
      p.look = (own && own.score > p.ranked[0].score - doubt ? own : p.ranked[0])?.style || styles[0];
      const sizes = p.samples.map((sample) => matcher.compare(sample, p.look)).filter(Boolean);
      const along = median(sizes.map((s) => s.along), p.para.size * scale) / scale;
      const up = median(sizes.map((s) => s.up), p.para.size * scale) / scale;
      p.along = median(p.chosen.flatMap(({ word, index, read }) => {
        const art = matcher.art(word.text, p.look);
        return art?.spread > 0.3 ? [read.words[index].spread / art.spread] : [];
      }), along);
      p.raw = Math.abs(Math.log(along / up)) < 0.06 ? along : up;
    }
    // Ukuran dan warna yang nyaris sama di satu halaman sebenarnya sama; bedanya hanya galat pengukuran.
    inked.sort((a, b) => b.weight - a.weight);
    const sizesSeen = [];
    const inksSeen = [];
    for (const p of inked) {
      const near = sizesSeen.find((s) => Math.abs(s - p.raw) < 0.035 * p.raw);
      if (!near) sizesSeen.push(niceSize(p.raw));
      const size = near || sizesSeen[sizesSeen.length - 1];
      p.ink = scanText.inkColor(p.chosen, matcher, p.look, size);
      let ink = inksSeen.find((c) => c.every((v, k) => Math.abs(v - p.ink[k]) < 26));
      if (!ink) inksSeen.push((ink = p.ink));
      settleScanStyle(p, {
        ...p.look, fontSize: size, color: rgb01ToHex(ink.map((v) => v / 255)), originalPdfFont: '', fontMatchedExact: true,
      }, matcher, bounds);
      out.push(p.para);
    }
  }
  return paras.filter((p) => out.includes(p));
}

/** Pasang gaya hasil pencocokan, lalu luruskan letak kata dan garis dasarnya dengan tinta di gambar. */
function settleScanStyle({ para, rows, along }, style, matcher, bounds) {
  const size = style.fontSize;
  const fit = clamp(along / size, 0.7, 1.4);
  const wide = size * fit;
  para.size = size;
  const gaps = [];
  para.lines.forEach((line, k) => {
    const read = rows[k];
    const heights = [];
    line.words.forEach((word, i) => {
      const [head, tail] = [word.units[0], word.units[word.units.length - 1]];
      if (word.written) {
        // Letak kata pengganti diketahui persis dari teksnya sendiri.
        const edge = (u) => matcher.art(u.t, styleOf(u));
        const [a, b] = [edge(head), edge(tail)];
        word.before = a?.left > 0 || a?.left < 0 ? a.left * head.c.op.ux : 0;
        word.after = b && !b.empty ? (b.advance - b.right) * tail.c.op.ux : 0;
        for (const u of word.units) u.w = u.c.adv;
        [word.u0, word.u1] = [head.x + word.before, tail.x + tail.w - word.after];
        heights.push(head.c.pv);
        return;
      }
      const ink = read?.words[i];
      const art = matcher.art(word.text, style);
      const drawn = art && !art.empty;
      if (ink && drawn && lettersIn(word.text)) heights.push(ink.cv - art.cv * size);
      if (ink && Math.abs(ink.u0 - word.u0) <= 0.6 * size && Math.abs(ink.u1 - word.u1) <= 0.6 * size && ink.u1 - ink.u0 >= 0.1) {
        // Letaknya dicocokkan lewat titik beratnya; tepi yang memudar di pindaian terbaca terlalu ke dalam.
        let [from, to] = [ink.u0, ink.u1];
        if (drawn) {
          const [a, b] = [ink.cu + (art.left - art.cu) * wide, ink.cu + (art.right - art.cu) * wide];
          if (Math.abs(a - from) < 0.12 * size && Math.abs(b - to) < 0.12 * size) [from, to] = [a, b];
        }
        const k2 = (to - from) / Math.max(0.01, word.u1 - word.u0);
        for (const u of word.units) {
          u.x = from + (u.x - word.u0) * k2;
          u.w = u.c.adv * k2;
        }
        [word.u0, word.u1] = [from, to];
      }
      // u0..u1 adalah tepi tintanya; hurufnya sendiri, seperti di teks biasa, punya sisi kosong di kiri dan kanannya.
      word.before = drawn ? art.left * wide : 0;
      word.after = drawn ? (art.advance - art.right) * wide : 0;
      for (const u of [head, tail]) u.w ??= u.c.adv;
      head.x -= word.before;
      head.w += word.before;
      tail.w += word.after;
    });
    const v = median(heights, line.v);
    if (Math.abs(v - line.v) < 0.35 * size) line.v = v;
    line.size = size;
    const solid = line.words.filter((w) => !w.marker);
    line.u0 = solid[0].u0;
    line.u1 = solid[solid.length - 1].u1;
    // Spasi mengisi celah di antara dua kata.
    const ends = solid.map((w) => [w.u0 - w.before, w.u1 + w.after]);
    const between = solid.slice(1).map((w, i) => ({ width: ends[i + 1][0] - ends[i][1], loose: w.written || solid[i].written }));
    gaps.push(between);
    line.units.forEach((u, i) => {
      if (!isSpace(u.t)) return;
      const n = solid.findIndex((w) => w.units.includes(line.units[i - 1]));
      if (n < 0 || !ends[n + 1]) return;
      // Celah di samping kata pengganti hanya sisa tempat kata lamanya; saat disusun ulang dipakai jarak yang lazim.
      Object.assign(u, { x: ends[n][1], w: Math.max(0.01, between[n].width), loose: between[n].loose });
    });
    const drawn = line.decos.map((deco) => ({ words: solid.filter((w) => w.units.some((u) => u.underline === deco)), offset: deco.offset, thick: deco.thick, deco }));
    const inks = (read?.underlines || []).map((rule) => {
      const under = solid.filter((w) => Math.min(w.u1, rule.u1) - Math.max(w.u0, rule.u0) > 0.6 * (w.u1 - w.u0));
      return { words: under, offset: ((rule.v0 + rule.v1) / 2 - line.v) / size, thick: (rule.v1 - rule.v0) / size };
    });
    line.rules = [...drawn, ...inks.filter((rule) => !drawn.some((d) => d.words.some((w) => rule.words.includes(w))))].filter((rule) => rule.words.length);
    for (const rule of line.rules) {
      const [a, b] = [rule.words[0].units[0], rule.words[rule.words.length - 1].units.slice(-1)[0]].map((u) => line.units.indexOf(u));
      for (const u of line.units.slice(Math.max(0, a), b + 1)) u.underline = rule;
    }
  });
  const body = para.lines.slice(1);
  para.u0 = Math.min(...para.lines.map((l) => l.u0));
  para.u1 = Math.max(...para.lines.map((l) => l.u1));
  para.v0 = para.lines[0].v - ASCENT * size;
  para.v1 = para.lines[para.lines.length - 1].v + DESCENT * size;
  para.leading = median(body.map((l, i) => l.v - para.lines[i].v), 0);
  para.lineHeight = para.leading ? round(para.leading / size, 1000) : 1.2;
  if (para.align === 'left' || para.align === 'justify') {
    para.indent = round(para.lines[0].u0 - para.u0, 1000);
    para.bodyIndent = round((body.length ? Math.min(...body.map((l) => l.u0)) : para.lines[0].u0) - para.u0, 1000);
  }
  para.runs = runsOf(para.units, (u) => {
    const own = u.c?.joined ? styleOf(u) : style;
    return sameStyle(own, style) ? style : own;
  });
  // Di teks rata kiri-kanan spasinya direnggangkan; yang paling mendekati aslinya adalah baris terapat.
  const firm = gaps.flat().some((g) => !g.loose);
  const widths = gaps.map((row) => row.filter((g) => !firm || !g.loose).map((g) => g.width));
  const usual = para.align === 'justify' ? Math.min(...widths.filter((row) => row.length > 1).map((row) => median(row, Infinity))) : median(widths.flat(), Infinity);
  para.scan = { style, fit, gap: clamp(Number.isFinite(usual) ? usual : 0.25 * size, 0.15 * size, 0.6 * size), reads: null };
  locateParagraph(para, bounds);
}

// ============================================================================
// 8. DOKUMEN TERBUKA & BANK FONT
// ============================================================================
/** Satu dokumen beserta hasil bacaan yang bisa dipakai ulang (font, struktur, model halaman). */
class EditorDoc {
  constructor(mupdf, filePath, password) {
    this.mupdf = mupdf;
    this.pdf = core.openAuthenticatedPdf(mupdf, filePath, password);
    this.fonts = new Map();
    this.probe = new FontProbe(mupdf);
    this.structure = new StructureIndex(this.pdf);
    this.pageCount = this.pdf.countPages();
    this.models = new Map();
    this.bank = null;
    this.uses = 0;
    this.previews = 0;
  }

  checkPage(pageIndex) {
    const i = Math.trunc(finiteOr(pageIndex, 0));
    if (i < 0 || i >= this.pageCount) throw new Error(`Halaman ${i + 1} tidak ada. Dokumen ini hanya punya ${this.pageCount} halaman.`);
    return i;
  }

  /** Model halaman untuk disunting. `keep` menyimpannya untuk panggilan berikut (pratinjau berulang). */
  model(page, pageIndex, keep) {
    if (this.models.has(pageIndex)) return this.models.get(pageIndex);
    const pageObj = this.pdf.findPage(pageIndex);
    const model = interpretPage(this.mupdf, this, page, pageObj);
    model.bounds = page.getBounds();
    joinWritten(model, pageIndex);
    buildParagraphs(this, model, pageIndex);
    if (keep) {
      if (this.models.size > 6) this.models.delete(this.models.keys().next().value);
      this.models.set(pageIndex, model);
    }
    return model;
  }

  /** Tulisan di gambar pindaian yang bisa disunting. `wanted` menghindari membaca gambarnya bila teksnya tidak dicari. */
  scans(page, pageIndex, model, wanted = null) {
    model.scanDraft ||= groupScans(model, pageIndex);
    if (model.scans) return model.scans;
    if (!model.scanDraft.length || (wanted && !model.scanDraft.some(wanted))) return [];
    model.scans = readScans(this, model, page, model.scanDraft);
    return model.scans;
  }

  destroy() {
    this.bank?.destroy();
    this.probe.destroy();
    this.models.clear();
    this.fonts.clear();
    destroyQuietly(this.pdf);
    this.pdf = null;
  }
}

/**
 * Font dan gambar baru untuk sebuah dokumen. Teks ditulis lewat pelukis di pdf-core ke dokumen bantu; font-nya dipangkas
 * di sana lalu baru dipindah, sehingga font asli dokumen tidak ikut ditulis ulang dan file bertanda tangan tetap kecil.
 */
class FontBank {
  constructor(mupdf, pdfDoc, live) {
    this.mupdf = mupdf;
    this.pdf = pdfDoc;
    this.live = live;
    this.scratch = new mupdf.PDFDocument();
    this.scratch.insertPage(-1, this.scratch.addPage([0, 0, 10, 10], 0, this.scratch.newDictionary(), ''));
    this.page = this.scratch.findPage(0);
    this.painter = core.createTextPainter(mupdf, this.scratch);
    this.refs = new Map();
    this.widths = new Map();
    this.texts = [];
    this.images = new Map();
    this.states = new Map();
    this.substituted = new Map(); // "A|B" → contoh huruf
    this.lacking = new Map(); // font asli|pengganti → huruf yang tidak tertanam
    this.missing = new Set();
  }

  /** Pembanding tulisan pindaian dengan font yang terpasang. */
  get matcher() {
    this.scanMatcher ||= new scanText.StyleMatcher(this.mupdf, this.painter);
    return this.scanMatcher;
  }

  /** Lebar huruf pada ukuran 1. Sekaligus mencatat huruf yang terpaksa memakai font lain. */
  width(ch, st) {
    const key = `${st.fontFamily}|${st.bold ? 1 : 0}${st.italic ? 1 : 0}|${ch}`;
    let w = this.widths.get(key);
    if (!w) {
      const line = this.painter.layout(ch, { family: st.fontFamily, bold: st.bold, italic: st.italic, size: 1 });
      const face = line.runs[0]?.face;
      let gid = 1;
      try {
        if (face && !face.builtin) gid = face.font.encodeCharacter(ch.codePointAt(0));
      } catch {
        gid = 0;
      }
      w = { w: line.width, family: face?.family || st.fontFamily, missing: !gid || (face?.builtin && ch !== '?' && core.winAnsiLiteral(ch) === '(?)') };
      this.widths.set(key, w);
    }
    if (!isSpace(ch)) {
      if (w.missing) this.missing.add(ch);
      else if (w.family.toLowerCase() !== String(st.fontFamily).toLowerCase() && !SAME_FAMILY.has(`${st.fontFamily}|${w.family}`.toLowerCase())) {
        this.noteSubstitution(st.fontFamily, w.family, ch);
      }
    }
    return w.w;
  }

  noteSubstitution(from, to, ch) {
    const key = `${from}|${to}`;
    if (!this.substituted.has(key)) this.substituted.set(key, new Set());
    const set = this.substituted.get(key);
    if (ch && set.size < 8) set.add(ch);
  }

  /** Font asli hanya tertanam sebagian dan tidak punya huruf ini; kata itu memakai font terpasang. */
  noteMissing(from, to, ch) {
    const key = `${from}|${to}`;
    if (!this.lacking.has(key)) this.lacking.set(key, new Set());
    const set = this.lacking.get(key);
    if (set.size < 8) set.add(ch);
  }

  draw(container, text, st, x, y, angleCw) {
    const line = this.painter.layout(text, { family: st.fontFamily, bold: st.bold, italic: st.italic, size: st.fontSize });
    const ops = this.painter.ops(this.page, line, { x, y, color: st.color, angleDeg: -angleCw });
    if (!this.live) this.texts.push(ops);
    return ops.replace(/\/(PSFont\d+) /g, (_, name) => `/${container.addResource(this.pdf, 'Font', this.fontRef(name), 'PSFont')} `);
  }

  fontRef(name) {
    if (!this.refs.has(name)) {
      const source = this.page.get('Resources').get('Font').get(name);
      this.refs.set(name, { source, ref: this.live ? this.pdf.graftObject(source) : this.pdf.addObject(this.pdf.newDictionary()) });
    }
    return this.refs.get(name).ref;
  }

  opacity(container, value, blend = null) {
    const key = `${round(value, 1000)}|${blend || ''}`;
    if (!this.states.has(key)) {
      const d = this.pdf.newDictionary();
      d.put('Type', this.pdf.newName('ExtGState'));
      d.put('ca', round(value, 1000));
      d.put('CA', round(value, 1000));
      if (blend) d.put('BM', this.pdf.newName(blend));
      this.states.set(key, this.pdf.addObject(d));
    }
    return container.addResource(this.pdf, 'ExtGState', this.states.get(key), 'PSGs');
  }

  image(bytes) {
    const key = crypto.createHash('sha1').update(bytes).digest('hex');
    if (!this.images.has(key)) {
      let img = null;
      try {
        img = new this.mupdf.Image(bytes);
        const orientation = jpegOrientation(bytes);
        const [w, h] = [img.getWidth(), img.getHeight()];
        const ref = this.pdf.addImage(img);
        this.images.set(key, { ref, orientation, width: orientation >= 5 ? h : w, height: orientation >= 5 ? w : h });
      } catch {
        throw new Error('Gambar tidak bisa dibaca. Gunakan file PNG, JPG, BMP, GIF, atau TIFF yang utuh.');
      } finally {
        destroyQuietly(img);
      }
    }
    return this.images.get(key);
  }

  /** Pangkas font di dokumen bantu, lalu isi tempat yang sudah dipesan di dokumen tujuan. */
  finish() {
    if (this.live || !this.refs.size) return;
    this.page.put('Contents', this.scratch.addStream(this.texts.join('\n'), {}));
    try {
      this.scratch.subsetFonts();
    } catch {
      // font tertanam penuh: lebih besar, tetapi benar
    }
    const map = this.pdf.newGraftMap();
    for (const { source, ref } of this.refs.values()) {
      const copy = map.graftObject(source);
      copy.forEach((v, k) => ref.put(k, v));
    }
    destroyQuietly(map);
  }

  warnings() {
    const out = [];
    for (const [key, chars] of this.lacking) {
      const [from, to] = key.split('|');
      // Hurufnya diambil dari font yang sama di komputer ini, jadi tidak ada bedanya di halaman.
      const match = fontCatalog.matchPdfFontToCatalog(from, {});
      if (match.matchedExact && match.fontFamily === to) continue;
      out.push(`Font "${from}" di dokumen ini tidak memuat huruf ${[...chars].map((c) => `"${c}"`).join(' ')}; katanya ditulis dengan "${to}" dari komputer ini.`);
    }
    for (const [key, chars] of this.substituted) {
      const [from, to] = key.split('|');
      out.push(`Font "${from}" tidak bisa dipakai untuk ${chars.size ? `huruf ${[...chars].map((c) => `"${c}"`).join(' ')}` : 'teks baru'}; bagian itu memakai "${to}".`);
    }
    if (this.missing.size) out.push(`Huruf ${[...this.missing].slice(0, 8).map((c) => `"${c}"`).join(' ')} tidak ada di font mana pun di komputer ini dan tampil sebagai tanda kosong.`);
    return out;
  }

  destroy() {
    this.painter.destroy();
    destroyQuietly(this.scratch);
  }
}
const SAME_FAMILY = new Set(['times|times roman', 'times new roman|times new roman']);

function jpegOrientation(b) {
  if (b[0] !== 0xff || b[1] !== 0xd8) return 1;
  try {
    for (let p = 2; p + 4 < b.length; ) {
      if (b[p] !== 0xff) return 1;
      const marker = b[p + 1];
      if (marker === 0xff) {
        p++;
        continue;
      }
      if (marker === 0xda) return 1;
      const len = b.readUInt16BE(p + 2);
      if (marker === 0xe1 && b.toString('latin1', p + 4, p + 8) === 'Exif') {
        const t = p + 10;
        const le = b.toString('latin1', t, t + 2) === 'II';
        const u16 = (o) => (le ? b.readUInt16LE(o) : b.readUInt16BE(o));
        const u32 = (o) => (le ? b.readUInt32LE(o) : b.readUInt32BE(o));
        const ifd = t + u32(t + 4);
        const n = u16(ifd);
        for (let i = 0; i < n; i++) {
          if (u16(ifd + 2 + i * 12) === 0x0112) {
            const v = u16(ifd + 2 + i * 12 + 8);
            return v >= 1 && v <= 8 ? v : 1;
          }
        }
        return 1;
      }
      p += 2 + len;
    }
  } catch {
    // EXIF rusak: gambar dipakai apa adanya
  }
  return 1;
}
/** Persegi satuan gambar mentah → persegi satuan gambar yang sudah tegak (y ke atas). */
const ORIENT = {
  1: IDENTITY, 2: [-1, 0, 0, 1, 1, 0], 3: [-1, 0, 0, -1, 1, 1], 4: [1, 0, 0, -1, 0, 1],
  5: [0, -1, -1, 0, 1, 1], 6: [0, -1, 1, 0, 0, 1], 7: [0, 1, 1, 0, 0, 0], 8: [0, 1, -1, 0, 1, 0],
};

// ============================================================================
// 9. TATA LETAK TEKS
// ============================================================================
const normColor = (c, fallback = '#000000') => rgb01ToHex(hexToRgb01(c, fallback));
const cleanInput = (t) => String(t ?? '').replace(/\r\n?/g, '\n').replace(/[\u00a0\t]/g, ' ').replace(/[\u0000-\u0009\u000b-\u001f\u200b\ufeff]/g, '').normalize('NFC');

/** Runs dari UI (atau bentuk lama {text,fontFamily,…}) → runs lengkap. Yang tidak disebut mengikuti `base`. */
function normalizeRuns(source, base = {}) {
  const list = Array.isArray(source.runs) ? source.runs : [source];
  return list
    .map((r) => ({
      text: cleanInput(r.text),
      fontFamily: String(r.fontFamily || base.fontFamily || 'Arial'),
      fontSize: clamp(finiteOr(r.fontSize, base.fontSize ?? 12), 1, 1638),
      bold: Boolean(r.bold ?? base.bold),
      italic: Boolean(r.italic ?? base.italic),
      underline: Boolean(r.underline ?? base.underline),
      color: normColor(r.color ?? base.color, '#0f172a'),
    }))
    .filter((r) => r.text);
}

/** Pasangkan teks baru dengan unit lama: awal dan akhir yang sama, lalu kata-kata yang sama di tengahnya. */
function matchUnits(oldText, newText) {
  const [a, b] = [oldText, newText];
  const pair = new Int32Array(b.length).fill(-1);
  let p = 0;
  while (p < a.length && p < b.length && a[p] === b[p]) {
    pair[p] = p;
    p++;
  }
  let q = 0;
  while (q < a.length - p && q < b.length - p && a[a.length - 1 - q] === b[b.length - 1 - q]) {
    pair[b.length - 1 - q] = a.length - 1 - q;
    q++;
  }
  const tokens = (s, from, to) => [...s.slice(from, to).matchAll(/\n|[^\S\n]+|[\p{L}\p{N}]+|./gsu)].map((m) => ({ t: m[0], at: from + m.index }));
  const ta = tokens(a, p, a.length - q);
  const tb = tokens(b, p, b.length - q);
  if (ta.length && tb.length && ta.length * tb.length <= 4e6) {
    const w = tb.length + 1;
    const len = new Uint16Array((ta.length + 1) * w);
    for (let i = ta.length - 1; i >= 0; i--) {
      for (let j = tb.length - 1; j >= 0; j--) {
        len[i * w + j] = ta[i].t === tb[j].t ? len[(i + 1) * w + j + 1] + 1 : Math.max(len[(i + 1) * w + j], len[i * w + j + 1]);
      }
    }
    for (let i = 0, j = 0; i < ta.length && j < tb.length; ) {
      if (ta[i].t === tb[j].t) {
        for (let k = 0; k < tb[j].t.length; k++) pair[tb[j].at + k] = ta[i].at + k;
        i++;
        j++;
      } else if (len[(i + 1) * w + j] >= len[i * w + j + 1]) i++;
      else j++;
    }
  }
  return pair;
}

/** Teks baru menjadi butir-butir; `u` menunjuk huruf lama yang dipertahankan. */
function itemsOf(runs, para) {
  const text = runs.map((r) => r.text).join('');
  const styles = [];
  for (const r of runs) for (let k = 0; k < r.text.length; k++) styles.push(r);
  const items = [];
  const pair = para ? matchUnits(para.chars, text) : null;
  for (let i = 0; i < text.length; ) {
    const st = styles[i];
    if (pair && pair[i] >= 0) {
      const u = para.units[para.owner[pair[i]]];
      const n = u.t.length;
      let whole = para.start[u.order] === pair[i] && i + n <= text.length;
      for (let k = 1; whole && k < n; k++) whole = pair[i + k] === pair[i] + k && styles[i + k] === st;
      if (whole && n) {
        const changed = !sameStyle(st, u.style) || st.underline !== u.style.underline;
        items.push({ t: u.t, u, st, changed });
        i += n;
        continue;
      }
    }
    const t = String.fromCodePoint(text.codePointAt(i));
    items.push({ t, u: null, st, changed: true });
    i += t.length;
  }
  return items;
}

const fontKey = (st) => `${st.fontFamily}|${st.bold ? 1 : 0}${st.italic ? 1 : 0}`;
const CJK = /[\u3000-\u9fff\uac00-\ud7af\uff00-\uffef]/;

/** Contoh huruf asli untuk tiap gaya di halaman: sumber font dan keadaan grafis bagi teks yang diketik dengan gaya itu. */
function templatesOf(model) {
  if (!model.templates) {
    model.templates = new Map();
    for (const p of model.paragraphs) {
      for (const u of p.units) if (u.c && u.style && !isSpace(u.t) && !model.templates.has(fontKey(u.style))) model.templates.set(fontKey(u.style), u);
    }
  }
  return model.templates;
}

/**
 * Tentukan cara menggambar setiap butir: huruf asli, kode lain dari font asli, atau font terpasang.
 * Satu kata selalu memakai satu font, supaya tidak ada huruf yang tampak menyimpang di tengah kata.
 */
function resolveItems(items, para, model, bank) {
  const local = new Map();
  if (para) for (const u of para.units) if (u.c && !isSpace(u.t) && !local.has(fontKey(u.style))) local.set(fontKey(u.style), u);
  const page = model && para ? templatesOf(model) : null;
  const template = (st) => local.get(fontKey(st)) || page?.get(fontKey(st)) || null;
  const original = (it) => {
    if (it.u?.c && fontKey(it.u.style) === fontKey(it.st)) return { c: it.u.c, code: it.u.c.code, w0: it.u.c.w0, scale: it.st.fontSize / it.u.style.fontSize, own: true };
    const tp = template(it.st);
    if (!tp) return null;
    const f = tp.c.font;
    const code = f?.codeFor(it.t);
    return code ? { c: tp.c, code, w0: f.width(toInt(code)), scale: it.st.fontSize / tp.style.fontSize, own: false } : undefined;
  };
  const advance = (d) => {
    const { op } = d.c;
    const extra = d.own ? d.c.extra : op.st.tc;
    return Math.abs((d.w0 * op.st.fs + extra) * op.st.th * op.perText) * d.scale;
  };
  const useFace = (it) => {
    it.d = { kind: 'face' };
    it.w = it.t.length > 1 ? [...it.t].reduce((a, ch) => a + bank.width(ch, it.st), 0) * it.st.fontSize : bank.width(it.t, it.st) * it.st.fontSize;
  };
  for (let i = 0; i < items.length; ) {
    const it = items[i];
    if (it.t === '\n') {
      it.w = 0;
      i++;
      continue;
    }
    if (isSpace(it.t)) {
      const d = original(it);
      if (d && d.c) {
        it.d = { kind: 'orig', ...d };
        it.w = advance(it.d);
        // Banyak pembuat PDF memetakan spasi ke U+00A0; kalau dipakai lagi, kalimat baru tidak ditemukan saat dicari.
        if (d.own && d.c.nbsp) it.d = { kind: 'gap' };
      } else if (d === undefined || (it.u && !it.u.c)) {
        // Font asli tidak punya huruf spasi (umum pada hasil LaTeX): cukup beri jarak.
        it.d = { kind: 'gap' };
        it.w = 0.25 * it.st.fontSize;
      } else useFace(it);
      i++;
      continue;
    }
    let j = i;
    while (j < items.length && !isSpace(items[j].t) && items[j].t !== '\n' && fontKey(items[j].st) === fontKey(it.st)) j++;
    const word = items.slice(i, j);
    const found = word.map(original);
    if (found.every(Boolean)) {
      word.forEach((w, k) => {
        w.d = { kind: 'orig', ...found[k] };
        w.w = advance(w.d);
      });
    } else {
      word.forEach(useFace);
      const k = found.findIndex((f) => f === undefined);
      if (k >= 0) {
        const f = template(it.st).c.font;
        for (let n = 0; n < word.length; n++) if (found[n] === undefined) bank.noteMissing(f.cleanName || it.st.fontFamily, it.st.fontFamily, word[n].t);
      }
    }
    i = j;
  }
}

/** Paragraf pindaian: kata yang tidak berubah memakai lebarnya di gambar, kata baru memakai font yang paling mirip. */
function resolveScanItems(items, para, bank) {
  const { scan, units } = para;
  const outside = (u) => !u || isSpace(u.t);
  for (let i = 0; i < items.length; ) {
    const it = items[i];
    if (it.t === '\n' || isSpace(it.t)) {
      const own = it.t !== '\n' && it.u?.w > 0 && !it.u.loose;
      it.d = { kind: own ? 'scan' : 'gap' };
      it.w = it.t === '\n' ? 0 : own ? it.u.w : scan.gap;
      i++;
      continue;
    }
    let j = i;
    while (j < items.length && !isSpace(items[j].t) && items[j].t !== '\n') j++;
    const word = items.slice(i, j);
    const intact = word.every((w, k) => w.u?.c && !w.changed && w.u.order === word[0].u.order + k) && outside(units[word[0].u.order - 1]) && outside(units[word[word.length - 1].u.order + 1]);
    for (const w of word) {
      w.d = { kind: intact ? 'scan' : 'face' };
      w.w = intact ? w.u.w ?? w.u.c.adv : bank.width(w.t, w.st) * w.st.fontSize * fitOf(w.st, scan);
    }
    i = j;
  }
}
/** Font pengganti diregangkan secukupnya supaya selebar tulisan di gambar; font pilihan pengguna tidak. */
const fitOf = (st, scan) => (fontKey(st) === fontKey(scan.style) ? scan.fit : 1);

/** Celah antarkata yang diregangkan supaya tepi kanannya rata: lebar celah biasanya, dan lebar celah teregang tiap baris (0: tidak teregang). */
function stretchOf(para) {
  const gaps = para.lines.map((l) => para.units.slice(l.first, l.end).flatMap((u, i, row) => {
    const [a, b] = [row[i - 1], row[i + 1]];
    return a && b && isSpace(u.t) && !isSpace(a.t) && !isSpace(b.t) && !u.brk ? [b.x - u.x] : [];
  }));
  const space = para.units.find((u) => u.c && u.t === ' ')?.c;
  const own = space ? Math.abs((space.w0 * space.op.st.fs + space.op.st.tc) * space.op.st.th * space.op.perText) : 0.25 * para.size;
  const free = median(para.lines.flatMap((l, k) => (l.brk === 'soft' ? [] : gaps[k])), own);
  const usual = Math.abs(free - own) < 0.3 * own ? free : own;
  const pulled = para.lines.map((l, k) => {
    const gap = median(gaps[k], usual);
    return l.brk === 'soft' && (gaps[k].length > 1 || para.align === 'justify') && Math.abs(gap - usual) > 0.04 * para.size ? gap : 0;
  });
  return pulled.some(Boolean) ? { usual, pulled } : null;
}

/** Baris asli yang bukan bagian kalimat bersambung. */
const standsAlone = (para, k) => para.lines[k].brk !== 'soft' && para.lines[k - 1]?.brk !== 'soft';

/**
 * Daftar isi dan isian bertitik-titik: titiknya dikurangi atau ditambah supaya ujung barisnya (nomor halaman) tetap di tepi semula
 * walau tulisan di depannya berubah panjang. `step(i)`: lebar butir i sampai butir berikutnya.
 */
function fitLeaders(items, para, step, { indent, widen }) {
  const out = [];
  for (let from = 0, to; from < items.length; from = to + 1) {
    to = items.findIndex((it, i) => i >= from && it.t === '\n');
    if (to < 0) to = items.length;
    out.push(...fitLeader(from, to), ...items.slice(to, to + 1));
  }
  return out;

  function fitLeader(from, to) {
    const row = items.slice(from, to);
    const text = row.map((it) => it.t).join('');
    const found = LEADER_RE.exec(text);
    if (!found) return row;
    const at = [];
    row.forEach((it, i) => it.t.split('').forEach(() => at.push(i)));
    const dots = [];
    for (let i = at[found.index]; i < row.length && (/^[._\u00b7\u2026]$/.test(row[i].t) || isSpace(row[i].t)); i++) if (!isSpace(row[i].t)) dots.push(i);
    const origin = row[dots.find((i) => row[i].u)]?.u.line;
    const line = para.lines[origin];
    if (!line || !standsAlone(para, origin) || !LEADER_RE.test(line.units.map((u) => u.t).join(''))) return row;
    const wide = row.reduce((sum, it, i) => sum + (i < row.length - 1 ? step(from + i) : it.w), 0);
    const spare = line.u1 - para.u0 - indent + widen - wide;
    const pitch = median(dots.slice(1).map((i, k) => Array.from({ length: i - dots[k] }, (_, j) => step(from + dots[k] + j)).reduce((a, b) => a + b, 0)));
    const count = Math.floor(spare / pitch + 0.01); // di bawah nol: banyaknya titik yang dibuang
    if (Math.abs(spare) < 0.3 || !(pitch > 0.5) || dots.length + count < 3) return row;
    const cell = row.slice(dots[0], dots[1]).map((it) => ({ ...it, u: null, changed: true, d: it.d && { ...it.d, own: false } }));
    cell[cell.length - 1].pad = pitch - cell.reduce((sum, it) => sum + it.w, 0);
    const lead = row.slice(0, dots[0]);
    const rest = row.slice(count < 0 ? dots[-count] : dots[0]);
    const gap = Math.max(0, spare - count * pitch);
    const added = Array.from({ length: Math.max(0, count) }, () => cell.map((it) => ({ ...it }))).flat();
    if (lead.length) lead.push({ ...lead.pop(), pad: gap });
    return [...lead, ...added, ...rest];
  }
}

/** Susun butir menjadi baris selebar `width`. Baris lama yang tidak berubah disalin apa adanya. */
function flowItems(items, { width, para, canCopy, justify, indent, bodyIndent, room }) {
  const lines = [];
  const lineAt = new Map();
  if (para && canCopy) para.lines.forEach((l, k) => l.end > l.first && lineAt.set(para.units[l.first], k));
  const linked = (i) => {
    const a = items[i]?.u;
    const b = items[i + 1]?.u;
    return a && b && a.line === b.line && b.order === a.order + 1 && !a.brk && !b.brk;
  };
  const stretch = para && !para.scan ? stretchOf(para) : null;
  /** Lebar dari butir i ke i+1; jarak antarhuruf asli (kerning, tabulasi) dipertahankan, kecuali celah yang hanya diregangkan. */
  const step = (i) => natural(i) + (items[i].pad || 0);
  const natural = (i) => {
    const it = items[i];
    const scale = it.d?.kind === 'orig' ? it.d.scale : it.u ? it.st.fontSize / it.u.style.fontSize : 1;
    const space = isSpace(it.t);
    const pulled = (space && stretch?.pulled[it.u?.line]) || 0;
    if (it.d && it.d.kind !== 'face' && !it.u?.loose && linked(i)) {
      const delta = (items[i + 1].u.x - it.u.x) * scale;
      const tab = pulled ? delta > 1.6 * pulled * scale : !justify || !para.scan || delta > 3 * it.w;
      if (space ? tab : delta > 0 && delta < it.w + 0.3 * it.st.fontSize) return delta;
    }
    return pulled || (stretch && it.u?.brk && it.t === ' ') ? stretch.usual * scale : it.w;
  };
  const intact = (k, i) => {
    const l = para.lines[k];
    const n = l.end - l.first;
    for (let j = 0; j < n; j++) {
      const it = items[i + j];
      if (!it || it.u !== para.units[l.first + j] || (it.changed && !it.u.brk)) return -1;
    }
    const next = items[i + n];
    if (!l.brk) return next && next.t !== '\n' ? -1 : n;
    if (l.brk === 'soft' && (l.dropped || l.tight) && next?.u !== para.units[l.end]) return -1;
    if (l.brk === 'soft' && !next) return n;
    // Kata pertama baris berikut diubah dan sekarang muat di baris ini: baris ini harus disusun ulang.
    if (l.brk === 'soft') {
      let w = 0;
      let altered = false;
      let j = i + n;
      for (; j < items.length && !isSpace(items[j].t); j++) {
        altered ||= !items[j].u || items[j].changed;
        w += step(j);
      }
      if (items[j] && items[j].t !== '\n' && items[j].changed && !items[j].u) altered ||= false;
      const right = l.u1 - para.u0 + 0.22 * l.size + w;
      if (altered && right <= width + 0.3) return -1;
    }
    return n;
  };
  if (para && !para.scan) items = fitLeaders(items, para, step, { indent, widen: Number.isFinite(width) ? width - (para.u1 - para.u0) : 0 });
  let i = 0;
  let fresh = true;
  let near = 0; // baris asli di sekitar butir yang sedang disusun
  while (i < items.length) {
    const k = items[i].u ? lineAt.get(items[i].u) : undefined;
    if (k !== undefined) {
      const n = intact(k, i);
      if (n >= 0) {
        const l = para.lines[k];
        const own = items.slice(i, i + n);
        i += n;
        let hard = l.brk === 'hard';
        if (!l.brk && items[i]?.t === '\n') {
          hard = true;
          i++;
        }
        lines.push({ copy: k, items: own, hard, last: i >= items.length, first: fresh });
        fresh = hard;
        if (hard && i >= items.length) lines.push({ items: [], xs: [], w: 0, hard: false, last: true, first: true });
        continue;
      }
    }
    if (para && lines.length) {
      // Baris yang diganti seluruhnya tidak punya huruf asli; letaknya di bawah baris sebelumnya.
      const before = lines[lines.length - 1];
      near = Math.min(para.lines.length - 1, (before.copy ?? near) + (before.hard ? 1 : 0));
    }
    for (let j = i; j < items.length && items[j].t !== '\n'; j++) {
      if (!items[j].u) continue;
      near = items[j].u.line;
      break;
    }
    // Baris yang berdiri sendiri boleh melebar sampai benda berikutnya. Di kalimat yang mengalir hanya kata yang lebih panjang dari
    // kolomnya yang boleh, supaya tidak terpotong di tengah.
    const space = room ? Math.max(width, room(near)) : width;
    const limit = room && standsAlone(para, near) ? space : width;
    const left = fresh ? indent : bodyIndent;
    const xs = [];
    let x = 0;
    let inked = 0; // lebar tanpa spasi di ujung
    let breakAt = -1;
    let breakW = 0;
    let j = i;
    let hard = false;
    for (; j < items.length; j++) {
      const it = items[j];
      if (it.t === '\n') {
        hard = true;
        break;
      }
      const w = step(j);
      if (!isSpace(it.t) && left + x + Math.min(w, it.w) > (breakAt > i ? limit : space) + 0.3 && j > i) {
        if (breakAt > i) {
          j = breakAt;
          inked = breakW;
        }
        break;
      }
      xs.push(x);
      x += w;
      if (isSpace(it.t)) {
        breakAt = j + 1;
        breakW = inked;
      } else {
        inked = x - w + it.w;
        const next = items[j + 1];
        if (next && ((/[-\u2010–—/]$/.test(it.t) && /\p{L}/u.test(next.t) && j > i) || CJK.test(it.t) || CJK.test(next.t))) {
          breakAt = j + 1;
          breakW = inked;
        }
      }
    }
    lines.push({ items: items.slice(i, j), xs: xs.slice(0, j - i), w: inked, left, limit, hard, last: j >= items.length, first: fresh });
    fresh = hard;
    if (hard && j + 1 >= items.length) lines.push({ items: [], xs: [], w: 0, left: indent, hard: false, last: true, first: true });
    i = hard ? j + 1 : j;
  }
  return lines;
}

// ============================================================================
// 10. PENYUNTING HALAMAN
// ============================================================================
const FLIP = [1, 0, 0, -1, 0, 0]; // ruang gambar (y ke atas) ↔ ruang tampilan (y ke bawah)
/** Jarak huruf, lebar, dan naik-turunnya teks di sekitar tempat sisip tidak boleh terbawa ke teks baru. */
const plainText = (st) => [st.tc && ' 0 Tc', st.tw && ' 0 Tw', st.th !== 1 && ' 100 Tz', st.rise && ' 0 Ts'].filter(Boolean).join('');

class PageEditor {
  constructor(doc, bank, page, pageIndex, { model, problem }) {
    this.doc = doc;
    this.mupdf = doc.mupdf;
    this.pdf = doc.pdf;
    this.bank = bank;
    this.page = page;
    this.pageIndex = pageIndex;
    this.pageObj = doc.pdf.findPage(pageIndex);
    this.model = model;
    this.root = model.page;
    this.frame = core.getPageFrame(doc.mupdf, page);
    this.bounds = page.getBounds();
    this.problem = problem;
    this.overlay = []; // operator dalam ruang gambar (y ke atas, titik asal = titik asal tampilan)
    this.created = [];
    this.touchedText = [];
    this.boxes = {};
    this.warnings = [];
    for (const c of model.containers) {
      c.edits = [];
      c.textOps = new Map();
      c.added = new Map();
      c.names = null;
      c.cut = new Set();
    }
    for (const r of model.rules) r.owner.removed.clear();
  }

  // ---------- tempat menyisipkan ----------
  /** Tempat terdekat dengan operator asal yang area potongnya memuat `need`; kalau tidak ada, di atas isi halaman. */
  siteFor({ st, level, inPlace }, need) {
    const fits = (s) => !s.clip || contains(s.clip, intersect(need, this.bounds)) || contains(s.clip, this.bounds);
    if (inPlace && fits(st)) return { ...inPlace, st };
    let lv = level;
    for (let guard = 0; lv && guard < 200; guard++) {
      if (lv.parent) {
        if (lv.closePos < 0) break;
        if (!lv.closeInText && fits(lv.outer)) return { kind: 'pos', container: lv.container, pos: lv.closePos, st: lv.outer };
        lv = lv.parent;
      } else {
        const d = lv.container.parentDo;
        if (!d) break;
        if (!d.inText && fits(d.st)) return { kind: 'pos', container: d.container, pos: d.end, st: d.st };
        lv = d.level;
      }
    }
    return { kind: 'overlay', container: this.root, st: initialState(IDENTITY) };
  }

  /** Sisipkan operator (ruang gambar) di tempat itu. `build(container, st)` mengembalikan teks operator. */
  insertAt(site, build) {
    const body = build(site.container, site.st);
    if (!body) return;
    if (site.kind === 'overlay') {
      this.overlay.push(body);
      return;
    }
    const inv = invert(site.st.ctm);
    if (!inv) {
      this.overlay.push(body);
      return;
    }
    const toSite = mul(FLIP, inv);
    const block = `q\n${fmtM(toSite)} cm${plainText(site.st)}\n${body}\nQ`;
    site.container.touched = true;
    if (site.kind === 'text') this.insertText(site, `ET\n${block}\nBT`);
    else if (site.kind === 'clip') {
      // Huruf baru ikut memotong hanya bila berada di BT … ET yang sama, jadi tanpa q/Q dan keadaannya dikembalikan sendiri.
      const { st, container } = site;
      const inner = body.replace(
        /\((?:\\[\s\S]|[^\\()])*\)|(?<!\S)(?:(?:q|Q|BT|ET|1 j|\S+ w|\S+ Tr)|((?:\S+ ){6})Tm)(?!\S)/g,
        (all, m) => (m ? `${fmtM(mul(m.trim().split(' ').map(Number), toSite))} Tm` : all[0] === '(' ? all : '')
      );
      const font = escName(container.addResource(this.pdf, 'Font', st.fontRef, 'PSFo'));
      this.insertText(site, `${plainText(st)}\n${inner}\n${this.colorOps(container, st.fill, false)} ${this.colorOps(container, st.stroke, true)} ${fmt(st.tc)} Tc ${fmt(st.tw)} Tw ${fmt(st.th * 100)} Tz ${fmt(st.rise)} Ts ${font} ${fmt(st.fs)} Tf`);
      this.textEdit(site.op).clipped = true;
    } else if (site.kind === 'swap') site.container.edits.push({ start: site.start, end: site.end, text: site.plain ? `\n${block}\n` : `\nET\n${block}\nBT\n` });
    else site.container.edits.push({ start: site.pos, end: site.pos, text: `\n${block}\n` });
  }

  insertText({ op, at }, text) {
    const { inserts } = this.textEdit(op);
    inserts.set(at, (inserts.get(at) || []).concat(text));
  }

  /** Area potong yang kehilangan semua hurufnya tidak memotong apa pun lagi dan gambarnya akan memenuhi halaman; ganti dengan area kosong. */
  closeTextClips() {
    const touched = this.model.containers.flatMap((c) => [...c.textOps.keys()]).filter((op) => op.st.tr >= 4);
    const inked = (op, gone) => op.chars.some((c) => !isSpace(c.u) && !gone?.has(c.i));
    for (const { ops } of new Set(touched.map((op) => op.textClip))) {
      const left = ops.some((op) => {
        const rec = op.container.textOps.get(op);
        return rec?.clipped || inked(op, rec?.remove);
      });
      const last = ops[ops.length - 1];
      if (!left && ops.some((op) => inked(op))) this.insertText({ op: last, at: last.chars.length }, 'ET\n0 0 0 0 re W n\nBT');
    }
  }

  textEdit(op) {
    const { container } = op;
    if (!container.textOps.has(op)) container.textOps.set(op, { remove: new Set(), inserts: new Map() });
    container.touched = true;
    return container.textOps.get(op);
  }

  removeChar(c) {
    this.textEdit(c.op).remove.add(c.i);
    for (const t of c.twins || []) this.textEdit(t.op).remove.add(t.i);
    for (const m of c.op.marks) {
      if (!m.actual || m.stripped === this) continue;
      // Teks pengganti (ActualText) lama akan tetap terbaca walau hurufnya sudah dicabut.
      m.stripped = this;
      let props = null;
      if (m.props instanceof Map) {
        props = new Map(m.props);
        props.delete('ActualText');
      } else if (m.mcid >= 0) props = new Map([['MCID', m.mcid]]);
      m.container.edits.push({ start: m.start, end: m.end, text: props?.size ? `${escName(m.tag)} ${serialize(props)} BDC` : `${escName(m.tag)} BMC` });
      m.container.touched = true;
    }
  }

  removeDecoration(d) {
    const { owner, sub } = d.rule;
    if (owner.removed.has(sub)) return;
    owner.removed.add(sub);
    owner.container.touched = true;
    owner.container.edits.push({ start: sub.start, end: sub.end, text: '' });
    if (owner.removed.size === owner.subs.length) owner.container.edits.push({ start: owner.start, end: owner.end, text: '' });
  }

  // ---------- keadaan grafis ----------
  colorOps(container, color, stroke) {
    const up = (s) => (stroke ? s.replace(/[a-z]+$/, (o) => o.toUpperCase()) : s);
    if (color.raw) return up(color.raw);
    const space = color.container?.lookup('ColorSpace', color.cs);
    const name = space ? container.addResource(this.pdf, 'ColorSpace', space, 'PSCs') : color.cs;
    const out = [up(`${escName(name)} cs`)];
    if (color.args || color.pattern) {
      let pattern = '';
      if (color.pattern) {
        const p = color.container?.lookup('Pattern', color.pattern);
        if (p) pattern = ` ${escName(container.addResource(this.pdf, 'Pattern', p, 'PSPt'))}`;
      }
      out.push(up(`${(color.args || []).map(fmt).join(' ')}${pattern} scn`));
    }
    return out.join(' ');
  }

  /** Samakan transparansi dan sejenisnya dengan keadaan asal bila tempat sisipnya berbeda. */
  gsOps(container, st, siteSt) {
    if (st.gs === siteSt.gs || (st.gs.length === siteSt.gs.length && st.gs.every((g, i) => g === siteSt.gs[i]))) return '';
    return st.gs.map((g) => `${escName(container.addResource(this.pdf, 'ExtGState', g, 'PSGs'))} gs`).join(' ');
  }

  // ---------- teks ----------
  /**
   * Gambar baris-baris hasil tata letak. `place(x, v)` memetakan koordinat kotak ke ruang tampilan;
   * `angle` sudut akhir, `turn` selisihnya dari sudut asli; `part` hanya hurufnya ('text') atau hanya garisnya ('rules').
   */
  drawLines(container, siteSt, lines, { place, angle, turn, opacity, underlineRef, part }) {
    const out = [];
    const rad = (turn * Math.PI) / 180;
    const [cos, sin] = [Math.cos(rad), Math.sin(rad)];
    if (opacity !== null) out.push(`/${this.bank.opacity(container, opacity)} gs`);
    const pos = (x, v) => {
      const [X, Y] = place(x, v);
      return [X, -Y];
    };
    for (const line of lines) {
      const { items, xs } = line;
      let i = part === 'rules' ? items.length : 0;
      while (i < items.length) {
        const it = items[i];
        if (!it.d || it.d.kind === 'gap') {
          i++;
          continue;
        }
        if (it.d.kind === 'face') {
          let j = i + 1;
          let x = xs[i] + it.w;
          let text = it.t;
          while (
            j < items.length && items[j].d?.kind === 'face' && items[j].st === it.st && Math.abs(xs[j] - x) < 0.01
          ) {
            text += items[j].t;
            x = xs[j] + items[j].w;
            j++;
          }
          if (text.trim() || j < items.length) {
            const [X, Y] = pos(line.x + xs[i], line.v);
            out.push(this.bank.draw(container, text, it.st, X, Y, angle));
          }
          i = j;
          continue;
        }
        // Huruf dari font asli: satu operator TJ per rangkaian, jaraknya persis seperti hasil tata letak.
        const { c } = it.d;
        const { op } = c;
        const { scale } = it.d;
        const recolor = it.u?.style ? it.st.color !== it.u.style.color : it.st.color !== normColor(c.color);
        const riseOf = (n) => n.rise ?? (n.d.own ? (n.d.c.pv - n.u.lineV) * n.d.scale : 0);
        const rise = riseOf(it);
        const S = op.size * scale;
        const lin = [c.m[0] * scale, c.m[1] * scale, c.m[2] * scale, c.m[3] * scale];
        const rot = [lin[0] * cos - lin[1] * sin, lin[0] * sin + lin[1] * cos, lin[2] * cos - lin[3] * sin, lin[2] * sin + lin[3] * cos];
        const axis = op.ux * scale;
        const tj = [];
        let hex = [];
        let pen = xs[i];
        let j = i;
        for (; j < items.length; j++) {
          const n = items[j];
          if (n.d?.kind === 'gap') continue;
          if (
            n.d?.kind !== 'orig' || n.st.color !== it.st.color || (n !== it && n.d.c.op !== op && !sameLook(n.d.c.op, op)) || Math.abs(n.d.scale - scale) > 1e-4
            || Math.abs(riseOf(n) - rise) > 0.02 || (n.u?.style ? n.st.color !== n.u.style.color : recolor) !== recolor
          ) break;
          const shift = xs[j] - pen;
          if (Math.abs(shift) > 0.004 && axis) {
            if (hex.length) tj.push(hexStr(hex));
            tj.push(fmt((-shift / axis) * 1000));
            hex = [];
          }
          hex.push(...n.d.code);
          pen = xs[j] + n.d.w0 * axis;
        }
        if (hex.length) tj.push(hexStr(hex));
        const fontName = container.addResource(this.pdf, 'Font', op.st.fontRef, 'PSFo');
        const [X, Y] = pos(line.x + xs[i], line.v + rise);
        const parts = ['q'];
        const gs = this.gsOps(container, op.st, siteSt);
        if (gs) parts.push(gs);
        if (opacity !== null && gs) parts.push(`/${this.bank.opacity(container, opacity)} gs`);
        const fill = recolor ? { raw: `${hexToRgb01(it.st.color).map(fmt).join(' ')} rg` } : op.st.fill;
        parts.push(this.colorOps(container, fill, false));
        const tr = op.st.tr % 4;
        if (tr === 1 || tr === 2) {
          const { ctm } = op.st;
          parts.push(this.colorOps(container, recolor ? fill : op.st.stroke, true), `${fmt(op.st.lw * Math.sqrt(Math.abs(ctm[0] * ctm[3] - ctm[1] * ctm[2])) * scale)} w`);
        }
        parts.push(`BT 0 Tc 0 Tw 100 Tz 0 Ts ${tr} Tr ${escName(fontName)} ${fmt(S)} Tf`);
        parts.push(`${fmtM([rot[0] / S, -rot[1] / S, rot[2] / S, -rot[3] / S, X, Y])} Tm [${tj.join('')}] TJ ET Q`);
        out.push(parts.join(' '));
        i = Math.max(j, i + 1);
      }
      // Garis bawah & coret digambar menurut tata letak baru.
      for (const kind of part === 'text' ? [] : ['underline', 'strike']) {
        for (let a = 0; a < items.length; a++) {
          const on = (n) => (kind === 'underline' ? n.st.underline : Boolean(n.u?.strike));
          if (!on(items[a]) || isSpace(items[a].t)) continue;
          let b = a;
          let lastInk = a;
          while (b + 1 < items.length && on(items[b + 1]) && items[b + 1].st.color === items[a].st.color) {
            b++;
            if (!isSpace(items[b].t)) lastInk = b;
          }
          const ref = items[a].u?.[kind] || (kind === 'underline' && underlineRef) || { offset: kind === 'underline' ? 0.11 : -0.26, thick: 0.055 };
          const size = items[a].st.fontSize;
          const x0 = line.x + xs[a];
          const x1 = line.x + xs[lastInk] + items[lastInk].w;
          const v = line.v + ref.offset * size;
          const half = Math.max(0.2, (ref.thick * size) / 2);
          const pts = [pos(x0, v - half), pos(x1, v - half), pos(x1, v + half), pos(x0, v + half)];
          out.push(`q ${hexToRgb01(items[a].st.color).map(fmt).join(' ')} rg ${pts.map((p, n) => `${fmt(p[0])} ${fmt(p[1])} ${n ? 'l' : 'm'}`).join(' ')} h f Q`);
          a = b;
        }
      }
    }
    return out.join('\n');
  }

  /**
   * Tata letak satu kotak teks. Menghasilkan baris dengan posisi (koordinat kotak: x ke kanan, v ke bawah dari tepi atas),
   * lebar akhir, dan tinggi.
   */
  layout(runs, { para = null, width, align, lineHeight, canCopy = false, room = null, hardOnly = false }) {
    const items = itemsOf(runs, para);
    if (para?.scan) resolveScanItems(items, para, this.bank);
    else resolveItems(items, para, this.model, this.bank);
    const opt = {
      // Lebar paragraf pindaian adalah lebar tintanya; baris yang pas di gambar tidak boleh patah karena galat ukur.
      width: hardOnly ? Infinity : width + (para?.scan ? 0.15 * para.size : 0), para, canCopy, justify: align === 'justify', indent: para?.indent || 0, bodyIndent: para?.bodyIndent || 0, room,
    };
    const lines = flowItems(items, opt);
    const widest = Math.max(0, ...lines.map((l) => (l.copy !== undefined ? para.lines[l.copy].u1 - para.u0 : (l.left || 0) + l.w)));
    if (hardOnly) width = Math.max(widest, para ? para.u1 - para.u0 : 0);
    const full = room ? Math.max(width, widest) : width;
    const x0 = align === 'center' ? (width - full) / 2 : align === 'right' ? width - full : 0;
    const baseSize = para?.size || items[0]?.st.fontSize || runs[0]?.fontSize || 12;
    const keepLeading = para && para.leading && Math.abs(lineHeight - para.lineHeight) < 0.002;
    const sizeOf = (l) => {
      if (l.copy !== undefined && !l.items.some((it) => it.changed && !it.u?.brk)) return para.lines[l.copy].size;
      const solid = l.items.filter((it) => it.t !== '\n' && !isSpace(it.t)).map((it) => it.st.fontSize);
      return solid.length ? Math.max(...solid) : null;
    };
    let v = 0;
    let prevLine = null;
    let prevSize = baseSize;
    lines.forEach((l, n) => {
      const size = sizeOf(l) || prevSize;
      const firstLine = l.items.find((it) => it.u)?.u.line;
      const lastLine = prevLine?.items.filter((it) => it.u).pop()?.u.line;
      if (n === 0) v = Math.abs(size - baseSize) < 0.06 || !para ? (para ? ASCENT * para.size : ASCENT * size) : ASCENT * size;
      else if (keepLeading && Math.abs(size - baseSize) < 0.06 && firstLine === lastLine + 1) v += para.lines[firstLine].v - para.lines[lastLine].v;
      else if (keepLeading && Math.abs(size - baseSize) < 0.06) v += para.leading;
      else v += lineHeight * size;
      l.v = v;
      l.size = size;
      prevLine = l;
      prevSize = size;
      if (l.copy !== undefined) {
        const src = para.lines[l.copy];
        l.x = 0;
        l.xs = l.items.map((it) => it.u.x - para.u0);
        l.w = src.u1 - src.u0;
        l.dv = v - (src.v - para.v0);
        if (para.scan) return;
        l.items.forEach((it, k) => {
          if (it.d && it.d.kind !== 'orig' && it.u.c && !it.changed) it.d = { kind: 'orig', c: it.u.c, code: it.u.c.code, w0: it.u.c.w0, scale: 1, own: true };
          else if (it.u && !it.u.c) it.d = { kind: 'gap' };
          void k;
        });
        return;
      }
      const slack = l.limit - l.left - l.w;
      if (align === 'center') l.x = (width - l.w) / 2;
      else if (align === 'right') l.x = width - l.w;
      else l.x = l.left;
      // Kalimat yang turun baris menempati seluruh lebarnya, walau baris terakhirnya pendek.
      if (!l.first || !(l.hard || l.last)) l.reach = align === 'center' ? [(width - l.limit) / 2, (width + l.limit) / 2] : align === 'right' ? [width - l.limit, width] : [l.left, l.limit];
      if (align === 'justify' && !l.hard && !l.last && slack > 0.01) {
        const inked = l.items.reduce((a, it, k) => (isSpace(it.t) ? a : k), 0);
        const gaps = l.items.slice(0, inked).filter((it) => isSpace(it.t)).length;
        if (gaps && slack / gaps < 1.5 * size) {
          let add = 0;
          l.items.forEach((it, k) => {
            l.xs[k] += add;
            if (isSpace(it.t) && k < inked) add += slack / gaps;
          });
        }
      }
    });
    return { lines, width: full, height: v + DESCENT * prevSize, x0 };
  }

  findParagraph(id) {
    const same = (p) => p.id === id;
    return this.model.paragraphs.find(same) || (/^p\d+-s/.test(id) ? this.doc.scans(this.page, this.pageIndex, this.model).find(same) : undefined);
  }

  /** Lebar yang tersedia bagi sebuah baris paragraf sampai benda di sampingnya, dalam kerangka paragraf itu. */
  roomFor(p, align, line) {
    const { group } = p;
    const own = new Set(p.lines.map((l) => l.seg));
    const corners = boundsOf([[0, 0], [1, 0], [1, 1], [0, 1]].map(([a, b]) => {
      const x = this.bounds[0] + a * (this.bounds[2] - this.bounds[0]);
      const y = this.bounds[1] + b * (this.bounds[3] - this.bounds[1]);
      return [x * group.cos + y * group.sin, -x * group.sin + y * group.cos];
    }));
    const margin = clamp(Math.min(...group.segs.map((s) => s.u0)) - corners[0], 14, 72);
    let left = corners[0] + margin;
    let right = corners[2] - margin;
    const gap = 0.5 * p.size;
    const beside = p.scan ? this.model.paragraphs.filter((q) => Math.abs(q.group.angle - group.angle) < 0.01).flatMap((q) => q.lines.map((l) => l.seg)) : [];
    for (const s of [...group.segs, ...beside]) {
      if (own.has(s) || !s.units.length || s.v + 0.2 * s.size < line.v - 0.8 * p.size || s.v - 0.8 * s.size > line.v + 0.2 * p.size) continue;
      if (s.u0 >= line.u1 - 0.5) right = Math.min(right, s.u0 - gap);
      if (s.u1 <= line.u0 + 0.5) left = Math.max(left, s.u1 + gap);
    }
    const pictures = this.model.images.map(({ st }) => ({ b: boundsOf(quadOf(st.ctm, 0, 0, 1, 1).map(([x, y]) => [x * group.cos + y * group.sin, -x * group.sin + y * group.cos])) }));
    for (const w of [...group.walls, ...pictures]) {
      if (w.h || w.b[1] > line.v - 0.2 * p.size || w.b[3] < line.v - 0.5 * p.size) continue;
      if (w.b[0] >= line.u1 - 0.5) right = Math.min(right, w.b[0] - 2);
      if (w.b[2] <= line.u0 + 0.5) left = Math.max(left, w.b[2] + 2);
    }
    if (p.marker) left = p.u0;
    if (align === 'center') return 2 * Math.min(right - (p.u0 + p.u1) / 2, (p.u0 + p.u1) / 2 - left);
    return align === 'right' ? p.u1 - left : right - p.u0;
  }

  /** Letak, lebar, dan sudut paragraf menurut suntingan. `stay`: kotaknya tidak dipindah, dilebarkan, atau diputar. */
  placing(para, ed) {
    const { group } = para;
    const W = this.bounds[2] - this.bounds[0];
    const H = this.bounds[3] - this.bounds[1];
    const oldAngle = normAngle(group.angle);
    const align = ['left', 'center', 'right', 'justify'].includes(ed.align) ? ed.align : para.align;
    const lineHeight = clamp(finiteOr(ed.lineHeight, para.lineHeight), 0.5, 10);
    const oldW = para.u1 - para.u0;
    const oldH = para.v1 - para.v0;
    const wGiven = finiteOr(ed.wNorm, para.box.wNorm);
    const sameW = Math.abs(wGiven - para.box.wNorm) * W < 0.06;
    const width = sameW ? oldW : Math.max(4, wGiven * W);
    const angle = ed.rotation === undefined || ed.rotation === null ? group.angle : finiteOr(ed.rotation, oldAngle);
    const turn = Math.abs(normAngle(angle) - oldAngle) < 0.02 ? 0 : angle - group.angle;
    const finalAngle = group.angle + turn;
    const xN = finiteOr(ed.xNorm, para.box.xNorm);
    const yN = finiteOr(ed.yNorm, para.box.yNorm);
    const fixed = turn === 0 && Math.abs(xN - para.box.xNorm) * W < 0.06 && Math.abs(yN - para.box.yNorm) * H < 0.06;
    const stay = sameW && fixed;
    const rad = (finalAngle * Math.PI) / 180;
    const [cos, sin] = [Math.cos(rad), Math.sin(rad)];
    // Titik kiri-atas kotak (sebelum diputar pada titik tengahnya) → titik asal kerangka teks.
    const boxH = finiteOr(ed.hNorm, null) === null ? oldH : Math.max(1, finiteOr(ed.hNorm, para.box.hNorm) * H);
    const cx = this.bounds[0] + xN * W + width / 2;
    const cy = this.bounds[1] + yN * H + boxH / 2;
    const origin = stay ? para.origin : [cx - (cos * width) / 2 + (sin * boxH) / 2, cy - (sin * width) / 2 - (cos * boxH) / 2];
    const place = (x, v) => [origin[0] + cos * x - sin * v, origin[1] + sin * x + cos * v];
    const opacity = ed.opacity === undefined || ed.opacity === null || finiteOr(ed.opacity, 1) >= 0.999 ? null : clamp(finiteOr(ed.opacity, 1), 0, 1);
    return { align, lineHeight, width, sameW, turn, finalAngle, fixed, stay, place, opacity, oldW, oldH };
  }

  editParagraph(para, ed, options = {}) {
    if (para.locked) throw new Error(para.locked);
    if (para.edited === this) throw new Error('Paragraf yang sama disunting dua kali dalam satu penyimpanan.');
    if (this.model.unreadable) throw new Error('Sebagian isi halaman ini rusak dan tidak terbaca, jadi teksnya tidak bisa disunting dengan aman.');
    para.edited = this;
    prepareParagraph(para);
    if (para.scan) return this.editScan(para, ed);
    const { align, lineHeight, width, sameW, turn, finalAngle, fixed, stay, place, opacity, oldW, oldH } = this.placing(para, ed);

    const runs = normalizeRuns(ed, para.runs[0]);
    const empty = !runs.some((r) => r.text.trim());
    if (para.clip && !empty && (!fixed || opacity !== null || runs.some((r) => !para.runs.some((own) => own.color === r.color)))) {
      throw new Error('Warna tulisan ini berasal dari gambar atau warna di belakangnya. Kata-katanya bisa diubah, tetapi warna, letak, dan kemiringannya tidak.');
    }
    const result = empty
      ? { lines: [], width: oldW, height: oldH, x0: 0 }
      : this.layout(runs, {
          para, width, align, lineHeight, hardOnly: Boolean(options.hardOnly),
          canCopy: sameW && align === para.align && !options.hardOnly,
          room: sameW && !options.hardOnly ? (k) => this.roomFor(para, align, para.lines[k]) : null,
        });

    const kept = new Set();
    const draw = [];
    for (const l of result.lines) {
      const changed = l.items.some((it) => it.changed && !it.u?.brk);
      if (l.copy !== undefined && stay && opacity === null && !changed && Math.abs(l.dv) < 0.02) kept.add(l.copy);
      else if (l.items.length) draw.push(l);
    }
    const removed = [];
    para.lines.forEach((l, k) => {
      if (kept.has(k)) return;
      for (const u of [...l.units, ...l.extra]) if (u.c) removed.push(u.c);
      l.decos.forEach((d) => this.removeDecoration(d));
    });
    const moveMarker = para.marker && (empty || !stay);
    let markerLine = null;
    if (moveMarker) {
      const us = para.marker.units.filter((u) => u.c);
      us.forEach((u) => removed.push(u.c));
      if (!empty) {
        us.forEach((u) => {
          u.lineV = para.lines[0].v;
          u.style ||= { ...styleOf(u), underline: false };
        });
        markerLine = {
          items: us.map((u) => ({ t: u.t, u, st: u.style, d: { kind: 'orig', c: u.c, code: u.c.code, w0: u.c.w0, scale: 1, own: true }, w: u.c.adv })),
          xs: us.map((u) => u.x - para.u0), x: 0, v: para.lines[0].v - para.v0,
        };
        draw.unshift(markerLine);
      }
    }
    removed.forEach((c) => this.removeChar(c));
    if (draw.length) {
      const pts = [];
      for (const l of draw) {
        const a = l.x + (l.xs[0] || 0);
        const b = l.x + Math.max(0, ...l.xs.map((x, k) => x + l.items[k].w));
        const s = l.size || para.size;
        pts.push(place(a, l.v - s), place(b, l.v - s), place(b, l.v + 0.3 * s), place(a, l.v + 0.3 * s));
      }
      // Tulisan utamanya di atas semua cetakan lainnya, seperti semula.
      const under = Math.max(-1, ...removed.flatMap((c) => (c.twins || []).map((t) => t.seq)));
      const above = removed.filter((c) => c.seq > under);
      const anchor = removed.length ? (above.length ? above : removed).reduce((a, c) => (c.seq < a.seq ? c : a)) : null;
      const lastChar = [...para.units].reverse().find((u) => u.c).c;
      const c = anchor || lastChar;
      const here = { kind: 'text', container: c.op.container, op: c.op, at: anchor ? c.i : c.i + 1 };
      const site = this.siteFor({ st: c.op.st, level: c.op.level, inPlace: c.op.textClip ? null : here }, boundsOf(pts));
      const underlineRef = para.units.find((u) => u.underline)?.underline || null;
      this.drawTwins(para, draw, removed, boundsOf(pts), { place, angle: finalAngle, turn, opacity });
      const write = (at, part) => this.insertAt(at, (container, st) => this.drawLines(container, st, draw, { place, angle: finalAngle, turn, opacity, underlineRef, part }));
      if (para.clip) {
        write({ ...here, kind: 'clip', st: c.op.st }, 'text');
        write(site, 'rules');
        this.warnHidden(para, place, draw, c.op.st.clip);
      } else write(site);
    }
    const box = empty
      ? { ...para.box, wNorm: 0, hNorm: 0 }
      : frameToNorm(this.bounds, place(result.x0, 0), finalAngle, result.width, result.height);
    if (!empty) this.warnOverlap(para, place, result);
    return { box, removed: removed.length, lines: result.lines.length };
  }

  /** Cetakan lain dari baris-baris baru (bayangan, garis luar, tebal buatan): masing-masing di urutan, geseran, dan warnanya sendiri. */
  drawTwins(para, lines, removed, box, look) {
    const depth = Math.max(0, ...removed.map((c) => c.twins?.length || 0));
    if (!depth) return;
    const solid = (it) => (it.u?.c && !isSpace(it.t) ? it.u.c : null);
    const used = new Set(lines.flatMap((l) => l.items.map((it) => it.u)));
    /** Huruf asli yang ditiru kata mulai butir n: huruf di kata itu sendiri, atau kata lama yang digantikannya. */
    const model = (items, n) => {
      for (let j = n; j < items.length && !isSpace(items[j].t); j++) if (solid(items[j])) return solid(items[j]);
      const before = items.slice(0, n).findLast((it) => it.u);
      const old = para.units.slice(before ? before.u.order + 1 : 0).find((u) => u.c && !isSpace(u.t));
      return old && !used.has(old) ? old.c : null;
    };
    const rad = (look.turn * Math.PI) / 180;
    const [cos, sin] = [Math.cos(rad), Math.sin(rad)];
    for (let k = 0; k < depth; k++) {
      const pairs = removed.filter((c) => c.twins?.[k]).map((c) => [c, c.twins[k]]);
      const [c0, t0] = pairs[0];
      const [dx, dy] = [t0.x - c0.x, t0.y - c0.y];
      const place = (x, v) => {
        const [X, Y] = look.place(x, v);
        return [X + dx * cos - dy * sin, Y + dx * sin + dy * cos];
      };
      const styles = new Map();
      const copies = lines.map((line) => {
        let near = line.items.map(solid).find(Boolean) || c0;
        return {
          ...line,
          items: line.items.map((it, n) => {
            near = solid(it) || ((n === 0 || isSpace(line.items[n - 1].t)) && model(line.items, n)) || near;
            const t = near.twins?.[k];
            if (!t || !it.d || it.d.kind === 'gap') return { ...it, d: null };
            // Tebal buatan memakai warna yang sama dengan tulisannya, jadi ikut berganti; bayangan dan garis luar tidak.
            const same = JSON.stringify(normColor(t.color)) === JSON.stringify(normColor(near.color));
            const color = same ? it.st.color : normColor(t.color);
            const key = JSON.stringify(color);
            if (!styles.has(it.st)) styles.set(it.st, new Map());
            const looks = styles.get(it.st);
            if (!looks.has(key)) looks.set(key, { ...it.st, color });
            const { d } = it;
            const own = d.own && near === it.u.c;
            return {
              ...it, u: null, st: looks.get(key), rise: d.own ? (d.c.pv - it.u.lineV) * d.scale : 0,
              d: own ? { ...d, c: t, code: t.code, w0: t.w0 } : d.kind === 'orig' && d.c.op.st.font === t.op.st.font ? { ...d, c: t } : d,
            };
          }),
        };
      });
      const { op, i } = pairs.reduce((a, [, t]) => (t.seq < a.seq ? t : a), t0);
      const site = this.siteFor({ st: op.st, level: op.level, inPlace: op.textClip ? null : { kind: 'text', container: op.container, op, at: i } }, box);
      this.insertAt(site, (container, st) => this.drawLines(container, st, copies, { ...look, place, part: 'text' }));
    }
  }

  /** Tulisan yang diwarnai lewat bentuk hurufnya hanya tampak sejauh gambar atau warna di belakangnya. */
  warnHidden(para, place, lines, clip) {
    const { paints } = para.clip;
    const shown = (x0, x1, v, size) => {
      const b = boundsOf([place(x0, v - 0.5 * size), place(x1, v)]);
      return paints.some((p) => contains(p, b)) && (!clip || contains(clip, b));
    };
    if (!para.lines.every((l) => shown(l.u0 - para.u0, l.u1 - para.u0, l.v - para.v0, l.size))) return;
    if (lines.every((l) => shown(l.x + l.xs[0], l.x + l.xs[l.xs.length - 1] + l.items[l.items.length - 1].w, l.v, l.size || para.size))) return;
    this.warnings.push(`Halaman ${this.pageIndex + 1}: gambar atau warna di belakang tulisan ini kurang lebar, jadi sebagian tulisannya tidak tampak. Persingkat tulisannya.`);
  }

  /** Teks yang bertambah panjang tidak mendorong isi lain; beri tahu bila menimpanya. */
  warnOverlap(para, place, r) {
    if (Math.abs(para.group.angle) > 0.01) return;
    const ink = (x0, x1, v, size) => [x0, v - 0.73 * size, x1, v + 0.12 * size];
    const inkOfLines = (p) => p.lines.map((l) => ink(l.u0, l.u1, l.v, p.size));
    const fresh = r.lines.flatMap((l) => {
      const parts = l.words ? l.words.map((w) => [w.x, w.old ? w.old.u1 - w.old.u0 : w.ink.width])
        : l.items.map((it, k) => [l.x + l.xs[k], it.w, isSpace(it.t)]).filter(([, , blank]) => !blank);
      if (!parts.length) return [];
      const [last, w] = parts[parts.length - 1];
      const [from, to] = l.reach || [parts[0][0], last + w];
      const [x, v] = place(from, l.v);
      return [ink(x, x + to - from, v, para.size)];
    });
    const all = boundsOf(fresh.flatMap((b) => [[b[0], b[1]], [b[2], b[3]]]));
    for (const q of [...this.model.paragraphs, ...(this.model.scans || [])]) {
      if (q === para || Math.abs(q.group.angle) > 0.01 || q.edited === this || q.u0 > all[2] || q.u1 < all[0] || q.v0 > all[3] || q.v1 < all[1]) continue;
      const theirs = inkOfLines(q);
      const hit = (list) => list.some((a) => theirs.some((b) => Math.min(a[2], b[2]) - Math.max(a[0], b[0]) > 1 && Math.min(a[3], b[3]) - Math.max(a[1], b[1]) > 0.2 * q.size));
      if (hit(fresh) && !hit(inkOfLines(para))) {
        this.warnings.push(`Halaman ${this.pageIndex + 1}: teks yang diubah sekarang menimpa "${q.text.replace(/\s+/g, ' ').slice(0, 40)}". Perkecil, lebarkan, atau geser salah satunya.`);
        return;
      }
    }
  }

  // ---------- tulisan di gambar pindaian ----------
  /**
   * Ubah tulisan di gambar: tinta kata yang berubah ditutup warna kertasnya, kata barunya ditulis dengan font yang paling
   * mirip, dan huruf tak tampaknya dicabut. Kata yang tidak berubah tetap gambar aslinya.
   */
  editScan(para, ed) {
    const at = this.placing(para, ed);
    const runs = normalizeRuns(ed, para.runs[0]);
    const empty = !runs.some((r) => r.text.trim());
    const still = at.stay && at.opacity === null && !empty;
    let plan = { lines: [], width: at.oldW, height: at.oldH, x0: 0 };
    if (!empty) {
      const sameShape = still && at.align === para.align && Math.abs(at.lineHeight - para.lineHeight) < 0.002;
      plan = (sameShape && this.settleScan(para, runs)) || this.flowScan(para, runs, at, still);
    }

    const kept = new Set(plan.lines.flatMap((l) => l.words.filter((w) => w.keep).map((w) => w.old)));
    // Garis bawah di gambar tidak bisa dipotong per kata: semua kata di atasnya ditulis ulang bersama garisnya.
    const broken = para.lines.map((line) => line.rules.filter((rule) => rule.words.some((w) => !kept.has(w))));
    for (const rule of broken.flat()) rule.words.forEach((w) => kept.delete(w));
    if (still && para.marker) para.lines[0].words.filter((w) => w.marker).forEach((w) => kept.add(w));
    const gone = para.lines.map((line) => line.words.filter((w) => !kept.has(w)));
    for (const l of plan.lines) l.words.forEach((w, i) => (w.more = i < l.words.length - 1)); // diikuti spasi
    const lines = plan.lines.map((l) => ({ v: l.v, words: l.words.filter((w) => !kept.has(w.old)) })).filter((l) => l.words.length);
    if (para.marker && !still && !empty) {
      const words = para.lines[0].words.filter((w) => w.marker);
      lines.unshift({ v: para.lines[0].v - para.v0, words: words.map((w) => ({ old: w, x: w.u0 - para.u0, more: true, items: w.units.map((u) => ({ t: u.t, u, st: para.scan.style })) })) });
    }
    for (const line of lines) {
      for (const word of line.words) {
        word.ink ||= this.inkOf(word.items, para.scan, word.old && word.items.every((it) => !it.changed) ? word.old.u1 - word.old.u0 : 0);
      }
    }
    const box = empty ? { ...para.box, wNorm: 0, hNorm: 0 } : frameToNorm(this.bounds, at.place(plan.x0, 0), at.finalAngle, plan.width, plan.height);
    const chars = this.hiddenChars(para, gone);
    if (chars.length || lines.length) {
      // Kata pengganti dari suntingan sebelumnya adalah teks biasa: cukup dicabut, tidak perlu ditambal.
      for (const { deco } of broken.flat()) if (deco) this.removeDecoration(deco);
      const inked = gone.map((list) => list.filter((w) => !w.written));
      const ruled = broken.map((rules) => rules.filter((rule) => !rule.deco));
      const reads = inked.some((list, k) => list.length || ruled[k].length) ? this.scanReads(para) : [];
      const patches = inked.map((list, k) => {
        if (!reads[k] || (!list.length && !ruled[k].length)) return null;
        const under = reads[k].underlines.filter((u) => ruled[k].some(({ words }) => {
          const [a, b] = [words[0].u0, words[words.length - 1].u1];
          return Math.min(u.u1, b) - Math.max(u.u0, a) > 0.5 * (b - a);
        }));
        return scanText.patchOver(reads[k], new Set(list.map((w) => para.lines[k].words.indexOf(w))), under);
      }).filter(Boolean);
      const pts = lines.flatMap((l) => l.words.flatMap((w) => [at.place(w.x, l.v - para.size), at.place(w.x + w.ink.width, l.v + 0.3 * para.size)]));
      for (const p of patches) pts.push(...[[p.u0, p.v0], [p.u1, p.v0], [p.u1, p.v1], [p.u0, p.v1]].map(([u, v]) => [u * para.group.cos - v * para.group.sin, u * para.group.sin + v * para.group.cos]));
      if (pts.length) {
        this.insertAt(this.scanSite(para, chars, boundsOf(pts)), (container) => [
          ...patches.map((p) => this.drawPatch(container, para.group, p)),
          lines.length ? `q\n${this.drawScanWords(container, para, lines, at)}\nQ` : '',
        ].filter(Boolean).join('\n'));
      }
      this.dropHidden(chars);
    }
    if (!empty) this.warnOverlap(para, at.place, plan);
    return { box, removed: chars.length, lines: plan.lines.length };
  }

  /** Butir sebaris menjadi kata. `old`: kata yang sama persis di gambar. */
  scanWords(para, items, xs = null) {
    para.scan.byUnit ||= new Map(para.lines.flatMap((line) => line.words.filter((w) => !w.marker).map((w) => {
      w.shown = w.units.filter((u) => u.order !== undefined);
      return [w.shown[0], w];
    })));
    const words = [];
    let word = null;
    items.forEach((it, i) => {
      if (isSpace(it.t)) {
        word = null;
        return;
      }
      if (!word) words.push((word = { items: [], x: xs ? xs[i] : 0 }));
      word.items.push(it);
    });
    for (const w of words) {
      const old = para.scan.byUnit.get(w.items[0].u);
      w.old = old && old.shown.length === w.items.length && w.items.every((it, i) => it.u === old.shown[i] && !it.changed) ? old : null;
    }
    return words;
  }

  /**
   * Ganti kata di tempatnya tanpa menggeser yang lain. Ini hasil terbaik untuk pindaian, karena kata yang tidak diubah tetap
   * tulisan aslinya. null bila barisnya tidak muat lagi atau pembagian barisnya ikut berubah.
   */
  settleScan(para, runs) {
    const { size, scan } = para;
    const items = itemsOf(runs, para);
    resolveScanItems(items, para, this.bank);
    const lines = [];
    let widest = para.u1;
    let i = 0;
    for (const [k, line] of para.lines.entries()) {
      // Batas baris: jeda asli di ujungnya, atau huruf pertama baris berikutnya bila katanya terpenggal.
      const isLast = k === para.lines.length - 1;
      const pause = !isLast && para.units[line.end - 1]?.brk ? para.units[line.end - 1] : null;
      const next = !isLast && !pause ? para.units[line.end] : null;
      const end = isLast ? items.length : items.findIndex((it, n) => n >= i && it.u === (pause || next));
      if (end < 0 || (next && items[end - 1]?.u !== para.units[line.end - 1])) return null;
      const row = items.slice(i, end);
      i = pause ? end + 1 : end;
      if (row.some((it) => it.t === '\n' || (it.u && it.u.line !== k))) return null;

      const olds = line.words.filter((w) => !w.marker);
      const words = this.scanWords(para, row);
      const v = line.v - para.v0;
      if (words.length === olds.length && words.every((w, n) => w.old === olds[n])) {
        lines.push({ v, words: words.map((w) => ({ ...w, x: w.old.u0 - para.u0, keep: true })) });
        continue;
      }
      if (!words.length) return null;
      let pen = null; // ujung kanan tinta kata terakhir
      let after = 0; // sisi kosong di kanan huruf terakhirnya
      let last = -1; // nomor kata lama terakhir, selama masih di tempat asalnya
      let fresh = []; // kata baru sejak kata asli terakhir
      for (const word of words) {
        const { old } = word;
        word.ink = this.inkOf(word.items, scan, old ? old.u1 - old.u0 : 0);
        const follow = pen === null ? line.u0 : pen + after + scan.gap + word.ink.left;
        if (old) {
          const n = olds.indexOf(old);
          const gap = old.u0 - (pen ?? line.u0);
          const usual = pen === null ? 0 : n > 0 ? old.u0 - olds[n - 1].u1 : scan.gap;
          word.keep = gap >= (pen === null ? -0.01 : 0.14 * size) && gap <= usual + (para.align === 'justify' ? 0.9 : 0.45) * size;
          if (!word.keep && para.align !== 'left') return null;
          word.x = word.keep ? old.u0 : follow;
          last = word.keep ? n : -1;
          // Kelebihan atau kekurangan tempatnya dibagi rata ke celah di sekitar kata-kata baru.
          const inner = fresh.length && fresh[0] !== words[0];
          const share = word.keep ? (gap - usual) / Math.max(1, fresh.length + (inner ? 1 : 0)) : 0;
          fresh.forEach((w, k) => (w.x += share * (inner ? k + 1 : k)));
          fresh = [];
        } else {
          const replaced = last >= 0 && !words.some((w) => w.old === olds[last + 1]) ? olds[last + 1] : null;
          word.x = replaced ? replaced.u0 : follow;
          last = -1;
          fresh.push(word);
        }
        pen = word.x + (old ? old.u1 - old.u0 : word.ink.width);
        after = word.ink.after;
        word.x -= para.u0;
      }
      const off = pen - line.u1;
      const limit = standsAlone(para, k) ? para.u0 + this.roomFor(para, para.align, line) : para.u1 + 0.4 * size;
      if (pen > limit || (para.align === 'right' && Math.abs(off) > 0.25 * size) || (para.align === 'center' && Math.abs(off) > 0.5 * size)) return null;
      if (line.brk === 'soft') {
        if (para.align === 'justify' && Math.abs(off) > 0.35 * size) return null;
        const first = para.lines[k + 1].words.find((w) => !w.marker);
        if (off < -0.5 * size && pen + scan.gap + first.u1 - first.u0 < para.u1 - 0.4 * size) return null; // kata berikutnya kini muat di baris ini
      }
      widest = Math.max(widest, pen);
      lines.push({ v, words });
    }
    return { lines, width: widest - para.u0, height: para.v1 - para.v0, x0: 0 };
  }

  /** Susun ulang paragraf pindaian. Kata yang kebetulan tetap di tempatnya dibiarkan sebagai gambar aslinya. */
  flowScan(para, runs, { width, align, lineHeight, sameW }, still) {
    const result = this.layout(runs, {
      para, width, align, lineHeight, canCopy: sameW && align === para.align,
      room: sameW ? (k) => this.roomFor(para, align, para.lines[k]) : null,
    });
    const lines = result.lines.map((l) => {
      const words = this.scanWords(para, l.items, l.xs);
      for (const word of words) {
        word.ink = this.inkOf(word.items, para.scan, word.old ? word.old.u1 - word.old.u0 : 0);
        word.x += l.x + (word.old ? word.old.before : word.ink.left);
      }
      if (l.copy === undefined && words.length) {
        // Tepi paragrafnya tepi tinta: sisi kosong huruf di ujung baris tidak ikut menggeser barisnya.
        const [a, b] = [words[0].old?.before ?? words[0].ink.left, words[words.length - 1].old?.after ?? words[words.length - 1].ink.after];
        const shift = align === 'right' ? b : align === 'center' ? (b - a) / 2 : -a;
        const spread = align === 'justify' && !l.hard && !l.last ? (a + b) / Math.max(1, words.length - 1) : 0;
        words.forEach((word, n) => (word.x += shift + spread * n));
      }
      for (const word of words) {
        if (word.old) word.keep = still && Math.abs(para.v0 + l.v - para.lines[word.old.line].v) < 0.06 * para.size && Math.abs(para.u0 + word.x - word.old.u0) < 0.1 * para.size;
      }
      return { v: l.v, words };
    });
    return { lines, width: result.width, height: result.height, x0: result.x0 };
  }

  /** Bentuk kata yang akan ditulis: potongan per gaya, jarak tepi kiri tinta dari titik awalnya, dan lebar tintanya. */
  inkOf(items, scan, slot = 0) {
    const pieces = [];
    for (const it of items) {
      const last = pieces[pieces.length - 1];
      if (last && last.st === it.st) last.text += it.t;
      else pieces.push({ st: it.st, text: it.t });
    }
    let pen = 0;
    let left = 0;
    let right = 0;
    pieces.forEach((p, i) => {
      const art = this.bank.matcher.art(p.text, p.st);
      p.fit = fitOf(p.st, scan);
      const k = p.st.fontSize * p.fit;
      p.x = pen;
      if (i === 0 && !art.empty) left = art.left * k;
      right = pen + (art.empty ? art.advance : art.right) * k;
      pen += art.advance * k;
    });
    const k = slot > 0 ? clamp(slot / Math.max(0.1, right - left), 0.85, 1.18) : 1;
    for (const p of pieces) {
      p.fit *= k;
      p.x *= k;
    }
    return { pieces, left: left * k, width: (right - left) * k, after: (pen - right) * k };
  }

  /** Tinta tiap baris paragraf, dibaca ulang hanya untuk paragraf yang benar-benar disunting. */
  scanReads(para) {
    if (!para.scan.reads) {
      const m = 2.2 * para.size;
      const all = para.lines.flatMap((l) => l.words);
      const box = [Math.min(...all.map((w) => w.u0)) - m, para.lines[0].v - m, Math.max(...all.map((w) => w.u1)) + m, para.lines[para.lines.length - 1].v + m];
      const sheet = new scanText.ScanSheet(this.mupdf, this.page, para.group, box, SCAN_SCALE);
      para.scan.reads = para.lines.map((l) => scanText.readLine(sheet, { v: l.v, size: l.size, words: l.words }));
    }
    return para.scan.reads;
  }

  /** Huruf tak tampak milik kata yang dihapus, beserta spasi sesudahnya. */
  hiddenChars(para, gone) {
    const chars = [];
    gone.forEach((list, k) => {
      if (!list.length) return;
      const line = para.lines[k];
      const row = [...line.units, ...(k === 0 && para.marker ? para.marker.units : [])];
      const doomed = new Set(list.flatMap((w) => w.units));
      row.forEach((u, i) => {
        if (u.c && (doomed.has(u) || (isSpace(u.t) && doomed.has(row[i - 1])))) chars.push(u.c);
      });
      if (list.length === line.words.length) for (const u of line.extra) if (u.c) chars.push(u.c);
    });
    return chars.sort((a, b) => a.seq - b.seq);
  }

  /** Tanda satu kata buatan aplikasi ini (lapisan OCR atau kata pengganti), dan apakah seluruh isinya ada di `chars`. */
  ownWord(c, chars) {
    const { marks, seq } = c.op;
    const mark = marks[marks.length - 1];
    if (!mark?.close || !(/^PSPOcr[WC]$/.test(mark.tag) || isWritten(mark)) || mark.container !== c.op.container) return null;
    const { ops } = this.model;
    const inside = (op) => op?.marks[op.marks.length - 1] === mark;
    let [from, to] = [seq, seq];
    while (inside(ops[from - 1])) from--;
    while (inside(ops[to + 1])) to++;
    const total = ops.slice(from, to + 1).reduce((a, op) => a + op.chars.length, 0);
    return { mark, written: isWritten(mark), whole: chars.filter((o) => inside(o.op)).length === total };
  }

  /**
   * Tempat menulis kata pengganti: di posisi kata lamanya supaya urutan bacanya tetap, kecuali gambarnya digambar
   * sesudah lapisan OCR dan akan menutupinya.
   */
  scanSite(para, chars, need) {
    const c = chars[0] || [...para.units].reverse().find((u) => u.c).c;
    let inPlace = null;
    let at = c.op;
    if (!c.op.textClip && !this.model.images.some((image) => image.seq > c.op.seq && !isPatch(image))) {
      const own = this.ownWord(c, chars);
      const { container } = c.op;
      if (own) {
        inPlace = { kind: 'swap', container, start: own.whole ? own.mark.start : own.mark.close, end: own.mark.close, mark: own.whole ? own.mark : null, plain: own.written };
        if (own.written) at = own.mark;
      } else inPlace = { kind: 'text', container, op: c.op, at: chars.length ? c.i : c.i + 1 };
    }
    const site = this.siteFor({ st: at.st, level: at.level, inPlace }, need);
    this.swapped = site.kind === 'swap' ? site.mark : null;
    return site;
  }

  /** Cabut huruf tak tampak. Kata utuh di lapisan OCR aplikasi ini dicabut bersama tandanya. */
  dropHidden(chars) {
    const done = new Set([this.swapped]);
    for (const c of chars) {
      const own = this.ownWord(c, chars);
      if (!own?.whole) this.removeChar(c);
      else if (!done.has(own.mark)) {
        done.add(own.mark);
        own.mark.container.touched = true;
        own.mark.container.edits.push({ start: own.mark.start, end: own.mark.close, text: '' });
      }
    }
    this.swapped = null;
  }

  /** Tambalan sewarna kertas, dibentuk oleh topeng seukuran tinta yang ditutupnya. */
  drawPatch(container, { cos, sin }, p) {
    const { pdf } = this;
    const image = (data, extra) => {
      const ref = pdf.addRawStream(zlib.deflateSync(data), { Type: 'XObject', Subtype: 'Image', Filter: 'FlateDecode', ...extra });
      this.created.push(ref);
      return ref;
    };
    const mask = image(p.mask, { Width: p.width, Height: p.height, ImageMask: true, BitsPerComponent: 1 });
    const paper = image(p.colors, { Width: p.count, Height: 1, ColorSpace: 'DeviceRGB', BitsPerComponent: 8, Mask: mask, [SCAN_PATCH_KEY]: true });
    const [w, h] = [p.u1 - p.u0, p.v1 - p.v0];
    const at = [p.u0 * cos - p.v1 * sin, p.u0 * sin + p.v1 * cos];
    return `q ${fmtM([w * cos, -w * sin, h * sin, h * cos, at[0], -at[1]])} cm /${container.addResource(pdf, 'XObject', paper, 'PSIm')} Do Q`;
  }

  drawScanWords(container, para, lines, { place, finalAngle, opacity }) {
    const out = [];
    const usual = para.units.find((u) => u.underline)?.underline || { offset: 0.11, thick: 0.055 };
    if (opacity !== null) out.push(`/${this.bank.opacity(container, opacity)} gs`);
    const rad = (-finalAngle * Math.PI) / 180;
    const [c, s] = [Math.cos(rad), Math.sin(rad)];
    const open = writeLook(para.scan);
    for (const { v, words } of lines) {
      for (const word of words) {
        const { pieces, left } = word.ink;
        out.push(open);
        pieces.forEach((p, n) => {
          const [X, y] = place(word.x - left + p.x, v);
          const Y = -y;
          const tail = n === pieces.length - 1 && word.more ? ' ' : '';
          const ops = this.bank.draw(container, p.text + tail, p.st, X, Y, finalAngle);
          const k = p.fit - 1;
          if (Math.abs(k) < 0.002) return out.push(ops);
          const m = [1 + k * c * c, k * c * s, k * c * s, 1 + k * s * s];
          return out.push(`q ${fmtM([...m, X - m[0] * X - m[2] * Y, Y - m[1] * X - m[3] * Y])} cm\n${ops}\nQ`);
        });
        out.push('EMC');
      }
      // Garis bawah menyambung dari kata ke kata.
      const under = (word) => word.items.some((it) => it.st.underline);
      for (let i = 0; i < words.length; i++) {
        if (!under(words[i])) continue;
        let j = i;
        while (j + 1 < words.length && under(words[j + 1])) j++;
        const { st, u } = words[i].items.find((it) => it.st.underline);
        const { offset, thick } = u?.underline || usual;
        const half = Math.max(0.2, (thick * st.fontSize) / 2);
        const middle = v + offset * st.fontSize;
        const right = words[j].x + words[j].ink.width;
        const corners = [[words[i].x, middle - half], [right, middle - half], [right, middle + half], [words[i].x, middle + half]].map(([x, y]) => place(x, y));
        out.push(`/${WRITTEN_TAG} BMC q ${hexToRgb01(st.color).map(fmt).join(' ')} rg ${corners.map(([x, y], n) => `${fmt(x)} ${fmt(-y)} ${n ? 'l' : 'm'}`).join(' ')} h f Q EMC`);
        i = j;
      }
    }
    return out.join('\n');
  }

  // ---------- gambar ----------
  findImage(id) {
    return describeImages(this.model, this.bounds, this.pageIndex).find((x) => x.info.id === id);
  }

  /** Matriks "persegi satuan (tegak, y ke atas) → ruang tampilan" untuk sebuah kotak yang diputar di titik tengahnya. */
  boxMatrix(box, rotation, flipH, flipV) {
    const W = this.bounds[2] - this.bounds[0];
    const H = this.bounds[3] - this.bounds[1];
    const w = Math.max(0.5, box.wNorm * W);
    const h = Math.max(0.5, box.hNorm * H);
    const cx = this.bounds[0] + box.xNorm * W + w / 2;
    const cy = this.bounds[1] + box.yNorm * H + h / 2;
    const rad = (finiteOr(rotation, 0) * Math.PI) / 180;
    const [c, s] = [Math.cos(rad), Math.sin(rad)];
    const unit = [flipH ? -w : w, 0, 0, flipV ? h : -h, flipH ? w / 2 : -w / 2, flipV ? -h / 2 : h / 2];
    return mul(unit, [c, s, -s, c, cx, cy]);
  }

  cropOf(crop) {
    if (!crop) return null;
    const v = { l: normOr(crop.left, 0), t: normOr(crop.top, 0), r: normOr(crop.right, 0), b: normOr(crop.bottom, 0) };
    if (v.l + v.r >= 0.995 || v.t + v.b >= 0.995) throw new Error('Potongan gambar (crop) tidak menyisakan apa pun.');
    return v.l + v.r + v.t + v.b > 1e-4 ? v : null;
  }

  /** Operator gambar: `target` memetakan bagian yang terlihat (setelah dipotong) ke ruang tampilan. */
  imageOps(target, crop, orient, drawOp) {
    const c = crop || { l: 0, t: 0, r: 0, b: 0 };
    const [sw, sh] = [1 - c.l - c.r, 1 - c.t - c.b];
    // gambar utuh → bagian yang terlihat menjadi persegi satuan → kotak tujuan
    const full = mul(mul([1 / sw, 0, 0, 1 / sh, -c.l / sw, -c.b / sh], target), FLIP);
    const parts = [`${fmtM(full)} cm`];
    if (crop) parts.push(`${fmt(c.l)} ${fmt(c.b)} ${fmt(sw)} ${fmt(sh)} re W n`);
    if (orient !== IDENTITY) parts.push(`${fmtM(orient)} cm`);
    parts.push(drawOp);
    return parts.join('\n');
  }

  readImage(ed) {
    if (ed.imageDataUrl) {
      const d = core.decodeDataUrl(ed.imageDataUrl);
      if (!d) throw new Error('Data gambar tidak valid.');
      return this.bank.image(d.bytes);
    }
    if (ed.imagePath) {
      if (!fs.existsSync(ed.imagePath)) throw new Error(`File gambar "${path.basename(String(ed.imagePath))}" tidak ditemukan.`);
      return this.bank.image(fs.readFileSync(ed.imagePath));
    }
    throw new Error('Gambar belum dipilih.');
  }

  editImage(ed) {
    const hit = this.findImage(ed.imageId);
    if (!hit) throw new Error('Gambar yang disunting tidak ditemukan lagi di halaman ini. Muat ulang halaman lalu coba lagi.');
    const { entry, info } = hit;
    if (entry.editedBy === this) throw new Error('Gambar yang sama disunting dua kali dalam satu penyimpanan.');
    if (this.model.unreadable) throw new Error('Sebagian isi halaman ini rusak dan tidak terbaca, jadi gambarnya tidak bisa disunting dengan aman.');
    const action = ed.action || 'place';
    if (!['place', 'delete', 'replace'].includes(action)) throw new Error(`Tindakan gambar "${action}" tidak dikenal.`);
    const fresh = action === 'replace' ? this.readImage(ed) : null;
    const crop = this.cropOf(ed.crop);
    entry.editedBy = this;
    const { container } = entry;
    container.touched = true;
    container.edits.push({ start: entry.start, end: entry.end, text: '' });
    if (entry.name) container.cut.add(entry);
    if (action === 'delete') return { xNorm: info.xNorm, yNorm: info.yNorm, wNorm: 0, hNorm: 0 };

    const box = {
      xNorm: finiteOr(ed.xNorm, info.xNorm), yNorm: finiteOr(ed.yNorm, info.yNorm), wNorm: finiteOr(ed.wNorm, info.wNorm), hNorm: finiteOr(ed.hNorm, info.hNorm),
    };
    // Pencerminan bawaan dokumen dipertahankan; flipH/flipV dari pengguna dihitung dari tampilan sekarang.
    const keep = !fresh;
    const fx = Boolean(ed.flipH) !== Boolean(keep && hit.flipH);
    const fy = Boolean(ed.flipV) !== Boolean(keep && hit.flipV);
    const target = this.boxMatrix(box, ed.rotation ?? info.rotation, fx, fy);
    let shown = keep ? hit.crop : null;
    if (crop) {
      // Potongan dihitung dari tampilan sekarang; pada gambar tercermin, sisi kiri tampilan adalah sisi kanan datanya.
      const [mx, my] = keep ? [hit.flipH, hit.flipV] : [false, false];
      const c = { l: mx ? crop.r : crop.l, r: mx ? crop.l : crop.r, t: my ? crop.b : crop.t, b: my ? crop.t : crop.b };
      const s = shown || { l: 0, r: 0, t: 0, b: 0 };
      const [w, h] = [1 - s.l - s.r, 1 - s.t - s.b];
      shown = { l: s.l + c.l * w, r: s.r + c.r * w, t: s.t + c.t * h, b: s.b + c.b * h };
    }
    const need = boundsOf(quadOf(target, 0, 0, 1, 1));
    const site = this.siteFor(
      { st: entry.st, level: entry.level, inPlace: entry.inText ? null : { kind: 'pos', container, pos: entry.end } },
      need
    );
    const opacity = ed.opacity === undefined || ed.opacity === null ? null : clamp(finiteOr(ed.opacity, 1), 0, 1);
    this.insertAt(site, (into, st) => {
      const parts = [];
      const gs = this.gsOps(into, entry.st, st);
      if (gs) parts.push(gs);
      if (opacity !== null) parts.push(`/${this.bank.opacity(into, opacity)} gs`);
      if (st !== entry.st) parts.push(this.colorOps(into, entry.st.fill, false));
      let drawOp;
      if (fresh) drawOp = `/${into.addResource(this.pdf, 'XObject', fresh.ref, 'PSIm')} Do`;
      else if (entry.inline) drawOp = Buffer.from(container.bytes.subarray(entry.start, entry.end)).toString('latin1');
      else if (into === container) {
        drawOp = `${escName(entry.name)} Do`;
        container.cut.delete(entry);
      } else drawOp = `/${into.addResource(this.pdf, 'XObject', entry.xo, 'PSIm')} Do`;
      parts.push(this.imageOps(target, shown, fresh ? ORIENT[fresh.orientation] : IDENTITY, drawOp));
      return parts.join('\n');
    });
    return box;
  }

  // ---------- objek baru ----------
  /** Kotak UI → ukuran titik + pembungkus rotasi. Operator digambar dalam kotak 0..w × 0..h dengan y ke atas. */
  boxFrame(ed, fallback = {}) {
    const W = this.bounds[2] - this.bounds[0];
    const H = this.bounds[3] - this.bounds[1];
    const box = {
      xNorm: finiteOr(ed.xNorm, fallback.x ?? 0), yNorm: finiteOr(ed.yNorm, fallback.y ?? 0), wNorm: finiteOr(ed.wNorm, fallback.w ?? 0.1), hNorm: finiteOr(ed.hNorm, fallback.h ?? 0.05),
    };
    const w = Math.max(0.5, box.wNorm * W);
    const h = Math.max(0.5, box.hNorm * H);
    const cx = this.bounds[0] + box.xNorm * W + w / 2;
    const cy = this.bounds[1] + box.yNorm * H + h / 2;
    const rad = (-finiteOr(ed.rotation, 0) * Math.PI) / 180;
    const [c, s] = [Math.cos(rad), Math.sin(rad)];
    const cm = mul([1, 0, 0, 1, -w / 2, -h / 2], [c, s, -s, c, cx, -cy]);
    return { box, w, h, cm: `${fmtM(cm)} cm` };
  }

  stroke(ed, { color, width }) {
    const raw = ed.strokeColor === undefined ? color : ed.strokeColor;
    const has = raw && !/^(none|transparent)$/i.test(raw);
    const w = clamp(finiteOr(ed.strokeWidth, width), 0, 400);
    if (!has || w <= 0) return null;
    const ops = [`${hexToRgb01(raw).map(fmt).join(' ')} RG ${fmt(w)} w`];
    if (ed.dash === 'dashed') ops.push(`0 J [${fmt(3.2 * w)} ${fmt(2.2 * w)}] 0 d`);
    else if (ed.dash === 'dotted') ops.push(`1 J [0 ${fmt(2.2 * w)}] 0 d`);
    return { ops: ops.join(' '), w, rgb: hexToRgb01(raw) };
  }

  fillOf(value, fallback = null) {
    const raw = value === undefined ? fallback : value;
    return raw && !/^(none|transparent)$/i.test(raw) ? `${hexToRgb01(raw).map(fmt).join(' ')} rg` : null;
  }

  drawShape(ed) {
    const opacity = clamp(finiteOr(ed.opacity, ed.type === 'highlight' ? 0.38 : ed.type === 'stamp' ? 0.85 : 1), 0, 1);
    const gs = opacity < 0.999 || ed.type === 'highlight' ? `/${this.bank.opacity(this.root, opacity, ed.type === 'highlight' ? 'Multiply' : null)} gs\n` : '';
    const put = (ops) => this.overlay.push(`q\n${gs}${ops}\nQ`);
    const W = this.bounds[2] - this.bounds[0];
    const H = this.bounds[3] - this.bounds[1];
    const P = (p) => {
      const x = finiteOr(p?.xNorm, NaN);
      const y = finiteOr(p?.yNorm, NaN);
      if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error('Koordinat titik tidak valid.');
      return [this.bounds[0] + x * W, -(this.bounds[1] + y * H)];
    };
    const at = ([x, y]) => `${fmt(x)} ${fmt(y)}`;
    const normBox = (pts) => {
      const b = boundsOf(pts);
      return {
        xNorm: round((b[0] - this.bounds[0]) / W, 1e6), yNorm: round((-b[3] - this.bounds[1]) / H, 1e6), wNorm: round((b[2] - b[0]) / W, 1e6), hNorm: round((b[3] - b[1]) / H, 1e6),
      };
    };
    /** Titik-titik bebas diputar pada pusat kotak pembatasnya. */
    const spin = (pts) => {
      const deg = finiteOr(ed.rotation, 0);
      if (!deg) return pts;
      const b = boundsOf(pts);
      const [cx, cy] = [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2];
      const rad = (-deg * Math.PI) / 180;
      const [c, s] = [Math.cos(rad), Math.sin(rad)];
      return pts.map(([x, y]) => [cx + (x - cx) * c - (y - cy) * s, cy + (x - cx) * s + (y - cy) * c]);
    };
    const invisible = () => new Error('Bentuk ini tidak punya garis maupun isian, jadi tidak akan terlihat.');

    switch (ed.type) {
      case 'rect':
      case 'ellipse': {
        const f = this.boxFrame(ed);
        const st = this.stroke(ed, { color: ed.type === 'rect' ? '#dc2626' : '#2563eb', width: 2 });
        const fill = this.fillOf(ed.fillColor);
        if (!st && !fill) throw invisible();
        const shape = ed.type === 'rect' ? rectPath(f.w, f.h, Math.max(0, finiteOr(ed.radiusPt, 0))) : ellipsePath(f.w, f.h);
        put(`${f.cm}\n${[fill, st?.ops].filter(Boolean).join(' ')}\n${shape} ${fill && st ? 'B' : fill ? 'f' : 'S'}`);
        return f.box;
      }
      case 'whiteout':
      case 'highlight': {
        const f = this.boxFrame(ed);
        const fill = ed.type === 'whiteout' ? this.fillOf(ed.fillColor, '#ffffff') || '1 1 1 rg' : this.fillOf(ed.fillColor || ed.color || '#facc15');
        const st = ed.strokeColor ? this.stroke(ed, { color: null, width: 1 }) : null;
        if (!fill && !st) throw invisible();
        put(`${f.cm}\n${fill || ''}${st ? ` ${st.ops}` : ''}\n0 0 ${fmt(f.w)} ${fmt(f.h)} re ${st && fill ? 'B' : st ? 'S' : 'f'}`);
        return f.box;
      }
      case 'line':
      case 'arrow': {
        const st = this.stroke(ed, { color: '#dc2626', width: 2.5 });
        if (!st) throw invisible();
        const [a, b] = spin([P({ xNorm: ed.x1Norm, yNorm: ed.y1Norm }), P({ xNorm: ed.x2Norm, yNorm: ed.y2Norm })]);
        const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
        const cap = ed.dash === 'dotted' || ed.dash === 'dashed' ? '' : '1 J ';
        if (ed.type === 'line' || len < 0.01) {
          put(`${st.ops} ${cap}${at(a)} m ${at(b)} l S`);
          return normBox([a, b]);
        }
        const head = Math.min(Math.max(9, st.w * 4.2), len);
        const [ux, uy] = [(b[0] - a[0]) / len, (b[1] - a[1]) / len];
        const half = head * 0.5;
        const neck = [b[0] - ux * head, b[1] - uy * head];
        const wing = (k) => [neck[0] - uy * half * k, neck[1] + ux * half * k];
        const shaft = [b[0] - ux * head * 0.9, b[1] - uy * head * 0.9];
        put(`${st.ops} ${cap}${at(a)} m ${at(shaft)} l S\n${st.rgb.map(fmt).join(' ')} rg ${at(b)} m ${at(wing(1))} l ${at(wing(-1))} l h f`);
        return normBox([a, b, wing(1), wing(-1)]);
      }
      case 'polygon':
      case 'polyline':
      case 'pen': {
        if (!Array.isArray(ed.points) || ed.points.length < (ed.type === 'pen' ? 1 : 2)) throw new Error('Coretan ini tidak punya cukup titik.');
        const st = this.stroke(ed, { color: ed.type === 'pen' ? '#0f172a' : '#dc2626', width: ed.type === 'pen' ? 2.2 : 2 });
        const fill = ed.type === 'polygon' ? this.fillOf(ed.fillColor) : null;
        if (!st && !fill) throw invisible();
        const pts = spin(ed.points.map(P));
        let d = `${at(pts[0])} m`;
        if (ed.type === 'pen') d += smoothPath(pts, at);
        else for (const p of pts.slice(1)) d += ` ${at(p)} l`;
        if (ed.type === 'polygon') d += ' h';
        const join = ed.dash === 'dashed' || ed.dash === 'dotted' || ed.type === 'polygon' ? '1 j' : '1 J 1 j';
        put(`${[fill, st?.ops, join].filter(Boolean).join(' ')}\n${d} ${fill && st ? 'B' : fill ? 'f' : 'S'}`);
        return normBox(pts);
      }
      case 'stamp': {
        const f = this.boxFrame(ed, { x: 0.5, y: 0.2, w: 0.24, h: 0.065 });
        const label = cleanInput(ed.label || 'DISETUJUI').replace(/\n/g, ' ').toUpperCase();
        const color = normColor(ed.color || ed.strokeColor, '#059669');
        const lw = clamp(finiteOr(ed.strokeWidth, 2.2), 0.2, 40);
        const st = { fontFamily: ed.fontFamily || 'Helvetica', bold: true, italic: false, fontSize: 1, color };
        const natural = Math.max(0.1, [...label].reduce((a, ch) => a + this.bank.width(ch, st), 0));
        st.fontSize = Math.max(2, Math.min(f.h * 0.52, (f.w - 4 * lw - 6) / natural));
        const fill = this.fillOf(ed.fillColor);
        const x = (f.w - natural * st.fontSize) / 2;
        const text = this.bank.draw(this.root, label, st, x, (f.h - st.fontSize * 0.72) / 2, 0);
        put(
          `${f.cm}\nq ${fill ? `${fill} ` : ''}${hexToRgb01(color).map(fmt).join(' ')} RG ${fmt(lw)} w 1 0 0 1 ${fmt(lw / 2)} ${fmt(lw / 2)} cm `
          + `${rectPath(Math.max(1, f.w - lw), Math.max(1, f.h - lw), Math.max(0, finiteOr(ed.radiusPt, 0)))} ${fill ? 'B' : 'S'} Q\n${text}`
        );
        return f.box;
      }
      default:
        throw new Error(`Jenis suntingan "${ed.type}" tidak dikenal.`);
    }
  }

  addImage(ed) {
    const img = this.readImage(ed);
    const W = this.bounds[2] - this.bounds[0];
    const H = this.bounds[3] - this.bounds[1];
    const crop = this.cropOf(ed.crop);
    const box = { xNorm: finiteOr(ed.xNorm, 0.1), yNorm: finiteOr(ed.yNorm, 0.1), wNorm: finiteOr(ed.wNorm, 0.25), hNorm: finiteOr(ed.hNorm, NaN) };
    if (!Number.isFinite(box.hNorm)) {
      const ratio = (img.height * (1 - (crop?.t || 0) - (crop?.b || 0))) / (img.width * (1 - (crop?.l || 0) - (crop?.r || 0)));
      box.hNorm = (box.wNorm * W * ratio) / H;
    }
    const opacity = clamp(finiteOr(ed.opacity, 1), 0, 1);
    const name = this.root.addResource(this.pdf, 'XObject', img.ref, 'PSIm');
    const gs = opacity < 0.999 ? `/${this.bank.opacity(this.root, opacity)} gs\n` : '';
    const target = this.boxMatrix(box, ed.rotation, ed.flipH, ed.flipV);
    this.overlay.push(`q\n${gs}${this.imageOps(target, crop, ORIENT[img.orientation], `/${name} Do`)}\nQ`);
    return box;
  }

  addText(ed, { baseline = null, runs = null } = {}) {
    const list = runs || normalizeRuns(ed, { fontSize: 14 });
    if (!list.some((r) => r.text.trim())) return null;
    const W = this.bounds[2] - this.bounds[0];
    const H = this.bounds[3] - this.bounds[1];
    const boxed = !runs && finiteOr(ed.wNorm, 0) > 0;
    const align = ['left', 'center', 'right', 'justify'].includes(ed.align) ? ed.align : 'left';
    const lineHeight = clamp(finiteOr(ed.lineHeight, 1.25), 0.5, 10);
    const r = this.layout(list, { width: boxed ? Math.max(4, Number(ed.wNorm) * W) : Infinity, align, lineHeight, hardOnly: !boxed });
    const xN = finiteOr(ed.xNorm, 0.1);
    const yN = finiteOr(ed.yNorm, 0.1);
    const angle = finiteOr(ed.rotation, 0);
    const rad = (angle * Math.PI) / 180;
    const [cos, sin] = [Math.cos(rad), Math.sin(rad)];
    const boxH = boxed && finiteOr(ed.hNorm, 0) > 0 ? Number(ed.hNorm) * H : r.height;
    const top = baseline === null ? this.bounds[1] + yN * H : this.bounds[1] + baseline * H - r.lines[0].v;
    const cx = this.bounds[0] + xN * W + r.width / 2;
    const cy = top + boxH / 2;
    const origin = [cx - (cos * r.width) / 2 + (sin * boxH) / 2, cy - (sin * r.width) / 2 - (cos * boxH) / 2];
    const place = (x, v) => [origin[0] + cos * x - sin * v, origin[1] + sin * x + cos * v];
    const opacity = finiteOr(ed.opacity, 1) >= 0.999 ? null : clamp(finiteOr(ed.opacity, 1), 0, 1);
    const bg = this.fillOf(ed.bgColor);
    if (bg) {
      const pts = [place(-3, -2), place(r.width + 3, -2), place(r.width + 3, r.height + 2), place(-3, r.height + 2)];
      const gs = opacity === null ? '' : `/${this.bank.opacity(this.root, opacity)} gs `;
      this.overlay.push(`q ${gs}${bg} ${pts.map(([x, y], i) => `${fmt(x)} ${fmt(-y)} ${i ? 'l' : 'm'}`).join(' ')} h f Q`);
    }
    this.overlay.push(`q\n${this.drawLines(this.root, initialState(IDENTITY), r.lines, { place, angle, turn: 0, opacity, underlineRef: null })}\nQ`);
    return frameToNorm(this.bounds, place(0, 0), angle, r.width, r.height);
  }

  /** Bentuk lama "edit-text": baris ditunjuk lewat kotaknya. Hurufnya tetap dicabut menurut identitas. */
  editLine(ed) {
    const W = this.bounds[2] - this.bounds[0];
    const H = this.bounds[3] - this.bounds[1];
    const x0 = this.bounds[0] + finiteOr(ed.origXNorm ?? ed.xNorm, 0) * W;
    const y0 = this.bounds[1] + finiteOr(ed.origYNorm ?? ed.yNorm, 0) * H;
    const x1 = x0 + Math.max(2, finiteOr(ed.origWNorm ?? ed.wNorm, 0.05) * W);
    const y1 = y0 + Math.max(2, finiteOr(ed.origHNorm ?? ed.hNorm, 0.02) * H);
    const inside = (c) => {
      const mx = c.x + c.adv / 2;
      const my = c.y - c.size * 0.3;
      return Math.abs(c.angle) < 20 && mx > x0 - 0.5 && mx < x1 + 0.5 && my > y0 && my < y1;
    };
    const chars = this.model.chars.filter((c) => c.ok && !c.hidden && c.size && inside(c));
    const segs = chars.length ? buildSegments({ rules: this.model.rules, areas: [] }, chars, NO_STRUCTURE).flatMap((g) => g.segs.map((s) => ({ s, g }))) : [];
    const runs = normalizeRuns(ed, {});
    if (!segs.length) {
      this.warnings.push(`Halaman ${this.pageIndex + 1}: teks asli "${String(ed.origText || '').slice(0, 40)}" tidak ditemukan; teks baru ditambahkan tanpa menghapus apa pun.`);
      return runs.length ? this.addText(ed, { baseline: finiteOr(ed.baselineYNorm, null), runs }) : null;
    }
    // Seluruh isi kotak dianggap satu baris: segmen yang terpecah oleh celah digabung lagi.
    const { g } = segs[0];
    g.edges = [-1e9, -1e9];
    const first = segs[0].s;
    for (const { s } of segs.slice(1)) first.units.push({ t: ' ', c: null, x: first.u1, like: s.units[0].c || s.units[0].like }, ...s.units);
    first.u1 = Math.max(...segs.map(({ s }) => s.u1));
    first.decos = segs.flatMap(({ s }) => s.decos || []);
    first.row.live = [first];
    const para = makeParagraph(g, [first], [], null, { pageLeft: first.u0, pageRight: first.u1, list: [first] });
    locateParagraph(para, this.bounds);
    const dx = finiteOr(ed.xNorm, 0) - finiteOr(ed.origXNorm, finiteOr(ed.xNorm, 0));
    const base = (para.lines[0].v - this.bounds[1]) / H;
    const dy = finiteOr(ed.baselineYNorm, base) - base;
    const list = runs.map((r) => (Math.abs(r.fontSize - para.runs[0].fontSize) < 0.06 ? { ...r, fontSize: para.runs[0].fontSize } : r));
    return this.editParagraph(
      para,
      { runs: list, align: 'left', lineHeight: 1.25, xNorm: para.box.xNorm + (Math.abs(dx) < 1e-4 ? 0 : dx), yNorm: para.box.yNorm + (Math.abs(dy) < 2e-3 ? 0 : dy), opacity: ed.opacity },
      { hardOnly: true }
    ).box;
  }

  apply(ed) {
    switch (ed.type) {
      case 'text-edit': {
        const p = this.findParagraph(ed.paragraphId);
        if (!p) throw new Error('Paragraf yang disunting tidak ditemukan lagi di halaman ini. Muat ulang halaman lalu coba lagi.');
        return this.editParagraph(p, ed).box;
      }
      case 'edit-text':
        return this.editLine(ed);
      case 'text':
        return this.addText(ed);
      case 'image':
        return this.addImage(ed);
      case 'image-edit':
        return this.editImage(ed);
      default:
        return this.drawShape(ed);
    }
  }

  // ---------- menulis hasil ----------
  compile(c) {
    const edits = [...c.edits];
    for (const [op, rec] of c.textOps) edits.push({ start: op.start, end: op.end, text: rewriteTextOp(op, rec) });
    edits.sort((a, b) => a.start - b.start || a.end - b.end);
    const parts = [];
    let at = 0;
    for (const e of edits) {
      if (e.start < at) continue;
      parts.push(c.bytes.subarray(at, e.start), Buffer.from(e.text, 'latin1'));
      at = e.end;
    }
    parts.push(c.bytes.subarray(at));
    return Buffer.concat(parts);
  }

  resourcesFor(c) {
    const own = this.pdf.newDictionary();
    c.res?.forEach((v, k) => own.put(k, v));
    const cutNames = new Set();
    for (const e of c.cut) if (!c.dos.some((d) => d !== e && d.name === e.name && !c.cut.has(d))) cutNames.add(e.name);
    const kinds = new Set([...c.added.keys(), ...(cutNames.size ? ['XObject'] : [])]);
    for (const kind of kinds) {
      const sub = this.pdf.newDictionary();
      const old = own.get(kind);
      if (!isNull(old) && old.isDictionary()) old.forEach((v, k) => !(kind === 'XObject' && cutNames.has(String(k))) && sub.put(k, v));
      for (const [name, ref] of c.added.get(kind) || []) sub.put(name, ref);
      own.put(kind, sub);
    }
    return own;
  }

  /** Tulis semua perubahan ke dokumen. Mengembalikan fungsi yang membuat halaman kembali seperti semula. */
  finish() {
    const { pdf, pageObj, root } = this;
    this.closeTextClips();
    const forms = this.model.containers.filter((c) => c.kind === 'form').reverse();
    for (const c of forms) {
      if (!c.touched) continue;
      // Form bisa dipakai bersama halaman lain: yang diubah adalah salinan khusus halaman ini.
      const ref = pdf.addStream(this.compile(c), {});
      this.created.push(ref);
      c.ref.forEach((v, k) => {
        if (!['Length', 'Filter', 'DecodeParms', 'DL'].includes(String(k))) ref.put(k, v);
      });
      ref.put('Resources', this.resourcesFor(c));
      const { parentDo } = c;
      const name = parentDo.container.addResource(pdf, 'XObject', ref, 'PSFm');
      parentDo.container.edits.push({ start: parentDo.start, end: parentDo.end, text: `${escName(name)} Do` });
      parentDo.container.cut.add(parentDo);
      parentDo.container.touched = true;
    }
    const oldContents = pageObj.get('Contents');
    const oldResources = pageObj.get('Resources');
    if (root.touched || root.added.size) pageObj.put('Resources', this.resourcesFor(root));
    const tail = `${root.openText ? '\nET' : ''}${'\nQ'.repeat(root.openLevels || 0)}`;
    if (root.touched) {
      const bytes = this.compile(root);
      pageObj.put('Contents', pdf.addStream(tail ? Buffer.concat([bytes, Buffer.from(tail)]) : bytes, {}));
    } else if (this.overlay.length && tail) {
      // Isi asli membuka q tanpa menutupnya: tutup dulu supaya objek baru tidak ikut tergeser atau terpotong.
      const arr = pdf.newArray();
      if (oldContents.isArray()) for (let i = 0; i < oldContents.length; i++) arr.push(oldContents.get(i));
      else arr.push(oldContents);
      arr.push(pdf.addStream(tail, {}));
      pageObj.put('Contents', arr);
    }
    if (this.overlay.length) {
      const [x0, , , y1] = this.bounds;
      core.appendOverlayStream(pdf, pageObj, `1 0 0 1 ${fmt(-x0)} ${fmt(y1)} cm\n${this.overlay.join('\n')}`, { frame: this.frame });
    }
    for (const c of this.model.containers) c.touched = false;
    return () => {
      const known = new Set();
      const drop = new Set(this.created.map((r) => r.asIndirect()));
      const collect = (o, fn) => {
        if (isNull(o)) return;
        if (o.isIndirect() && o.isStream()) fn(o.asIndirect());
        else if (o.isArray()) for (let i = 0; i < o.length; i++) if (o.get(i).isIndirect()) fn(o.get(i).asIndirect());
      };
      collect(oldContents, (n) => known.add(n));
      collect(pageObj.get('Contents'), (n) => !known.has(n) && drop.add(n));
      if (isNull(oldContents)) pageObj.delete('Contents');
      else pageObj.put('Contents', oldContents);
      if (isNull(oldResources)) pageObj.delete('Resources');
      else pageObj.put('Resources', oldResources);
      for (const n of drop) {
        try {
          pdf.deleteObject(n);
        } catch {
          // sudah tidak ada
        }
      }
    };
  }
}

const NO_STRUCTURE = { block: () => null };

function prepareParagraph(p) {
  if (p.chars !== undefined) return;
  p.chars = '';
  p.owner = [];
  p.start = [];
  p.units.forEach((u, i) => {
    u.order = i;
    u.lineV = p.lines[u.line].v;
    p.start[i] = p.chars.length;
    for (let k = 0; k < u.t.length; k++) p.owner.push(i);
    p.chars += u.t;
  });
}

const near = (a, b) => Math.abs(a - b) < 1e-3 * Math.max(1, Math.abs(a));
/** Dua operator teks yang hurufnya bisa digambar dengan satu operator baru tanpa perbedaan rupa. */
function sameLook(a, b) {
  if (a === b) return true;
  const [x, y] = [a.chars[0], b.chars[0]];
  const sameColor = (p, q) =>
    p === q || (p.raw && p.raw === q.raw) || (!p.raw && !q.raw && p.cs === q.cs && p.container === q.container && p.pattern === q.pattern && String(p.args) === String(q.args));
  return (
    a.st.font === b.st.font && a.st.tr === b.st.tr && x.m.every((v, i) => near(v, y.m[i])) && sameColor(a.st.fill, b.st.fill)
    && (a.st.tr % 4 === 0 || sameColor(a.st.stroke, b.st.stroke)) && a.st.gs.length === b.st.gs.length && a.st.gs.every((g, i) => g === b.st.gs[i])
  );
}

/** Operator teks tanpa huruf yang dicabut; huruf yang tinggal tidak bergeser sedikit pun. */
function rewriteTextOp(op, { remove, inserts }) {
  const { st } = op;
  const out = [];
  if (op.name === '"') out.push(`${fmt(st.tw)} Tw ${fmt(st.tc)} Tc`);
  if (op.name !== 'Tj' && op.name !== 'TJ') out.push('T*');
  let arr = [];
  let hex = [];
  let shift = 0;
  const flushHex = () => {
    if (hex.length) arr.push(hexStr(hex));
    hex = [];
  };
  const flushShift = () => {
    if (Math.abs(shift) > 1e-6) arr.push(fmt(shift));
    shift = 0;
  };
  const flush = () => {
    flushHex();
    flushShift();
    if (arr.length) out.push(`[${arr.join(' ')}] TJ`);
    arr = [];
  };
  const addShift = (n) => {
    flushHex();
    shift += n;
  };
  const insert = (i, tx) => {
    const blocks = inserts.get(i);
    if (!blocks) return;
    flush();
    out.push(`${blocks.join('\n')}\n${fmtM(op.tlm)} Tm`);
    const unit = st.fs * st.th;
    if (Math.abs(tx) > 1e-6 && Math.abs(unit) > 1e-9) out.push(`[${fmt((-tx * 1000) / unit)}] TJ`);
  };
  for (const el of op.elems) {
    if (typeof el === 'number') {
      addShift(el);
      continue;
    }
    for (const c of el) {
      insert(c.i, c.tx);
      if (remove.has(c.i)) addShift(st.fs ? (-(c.w0 * st.fs + c.extra) * 1000) / st.fs : 0);
      else {
        flushShift();
        hex.push(...c.code);
      }
    }
  }
  insert(op.chars.length, op.txEnd);
  flush();
  return out.join('\n');
}

const K = 0.5522847498;
function ellipsePath(w, h) {
  const [rx, ry] = [w / 2, h / 2];
  const p = (x, y) => `${fmt(rx + x * rx)} ${fmt(ry + y * ry)}`;
  return `${p(1, 0)} m ${p(1, K)} ${p(K, 1)} ${p(0, 1)} c ${p(-K, 1)} ${p(-1, K)} ${p(-1, 0)} c ${p(-1, -K)} ${p(-K, -1)} ${p(0, -1)} c ${p(K, -1)} ${p(1, -K)} ${p(1, 0)} c h`;
}
function rectPath(w, h, radius) {
  const r = Math.min(radius, w / 2, h / 2);
  if (!(r > 0.01)) return `0 0 ${fmt(w)} ${fmt(h)} re`;
  const k = r * (1 - K);
  const p = (x, y) => `${fmt(x)} ${fmt(y)}`;
  return [
    `${p(r, 0)} m ${p(w - r, 0)} l ${p(w - k, 0)} ${p(w, k)} ${p(w, r)} c`,
    `${p(w, h - r)} l ${p(w, h - k)} ${p(w - k, h)} ${p(w - r, h)} c`,
    `${p(r, h)} l ${p(k, h)} ${p(0, h - k)} ${p(0, h - r)} c`,
    `${p(0, r)} l ${p(0, k)} ${p(k, 0)} ${p(r, 0)} c h`,
  ].join(' ');
}
/** Coretan tangan: kurva yang melewati semua titik (Catmull-Rom). Satu titik menjadi noktah. */
function smoothPath(pts, at) {
  if (pts.length === 1) return ` ${at(pts[0])} l`;
  if (pts.length === 2) return ` ${at(pts[1])} l`;
  let d = '';
  for (let i = 0; i + 1 < pts.length; i++) {
    const [p0, p1, p2, p3] = [pts[i - 1] || pts[i], pts[i], pts[i + 1], pts[i + 2] || pts[i + 1]];
    d += ` ${at([p1[0] + (p2[0] - p0[0]) / 6, p1[1] + (p2[1] - p0[1]) / 6])} ${at([p2[0] - (p3[0] - p1[0]) / 6, p2[1] - (p3[1] - p1[1]) / 6])} ${at(p2)} c`;
  }
  return d;
}

// ============================================================================
// 10b. BARIS TEKS (bentuk lama `lines`)
// ============================================================================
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
// 11. GAMBAR DI HALAMAN
// ============================================================================
function describeImages(model, bounds, pageIndex) {
  const W = Math.max(1, bounds[2] - bounds[0]);
  const H = Math.max(1, bounds[3] - bounds[1]);
  const out = [];
  model.images.forEach((entry, i) => {
    if (isPatch(entry)) return;
    const T = entry.st.ctm;
    const inv = invert(T);
    if (!inv) return;
    let crop = null;
    if (entry.st.clip) {
      const full = boundsOf(quadOf(T, 0, 0, 1, 1));
      const seen = intersect(entry.st.clip, full);
      if (seen[2] - seen[0] < 0.2 || seen[3] - seen[1] < 0.2) return; // seluruhnya terpotong: tidak terlihat
      const straight = (Math.abs(T[1]) < 1e-3 * Math.abs(T[0]) && Math.abs(T[2]) < 1e-3 * Math.abs(T[3])) || (Math.abs(T[0]) < 1e-3 * Math.abs(T[1]) && Math.abs(T[3]) < 1e-3 * Math.abs(T[2]));
      if (straight && !contains(entry.st.clip, full, 0.3)) {
        const u = boundsOf([[seen[0], seen[1]], [seen[2], seen[1]], [seen[2], seen[3]], [seen[0], seen[3]]].map(([x, y]) => apply(inv, x, y)));
        crop = { l: clamp(u[0], 0, 1), b: clamp(u[1], 0, 1), r: clamp(1 - u[2], 0, 1), t: clamp(1 - u[3], 0, 1) };
      }
    }
    const c = crop || { l: 0, t: 0, r: 0, b: 0 };
    const [bl, br, tr, tl] = quadOf(T, c.l, c.b, 1 - c.r, 1 - c.t);
    let ux = [tr[0] - tl[0], tr[1] - tl[1]];
    const vy = [bl[0] - tl[0], bl[1] - tl[1]];
    const w = Math.hypot(...ux);
    const h = Math.hypot(...vy);
    // Gambar tercermin: pilih tafsiran (kiri-kanan atau atas-bawah) yang sudut putarnya paling kecil.
    let flipH = false;
    let flipV = false;
    if (ux[0] * vy[1] - ux[1] * vy[0] < 0) {
      if (ux[0] >= 0) flipV = true;
      else {
        flipH = true;
        ux = [-ux[0], -ux[1]];
      }
    }
    const cx = (tl[0] + br[0]) / 2;
    const cy = (tl[1] + br[1]) / 2;
    let pw = 0;
    let ph = 0;
    if (entry.inline) {
      pw = Number(entry.inline.dict.get('Width')) || 0;
      ph = Number(entry.inline.dict.get('Height')) || 0;
    } else {
      pw = entry.xo.get('Width').isNumber() ? entry.xo.get('Width').asNumber() : 0;
      ph = entry.xo.get('Height').isNumber() ? entry.xo.get('Height').asNumber() : 0;
    }
    const box = { xNorm: round((cx - w / 2 - bounds[0]) / W, 1e6), yNorm: round((cy - h / 2 - bounds[1]) / H, 1e6), wNorm: round(w / W, 1e6), hNorm: round(h / H, 1e6) };
    const mark = crypto.createHash('sha1').update(T.map((v) => v.toFixed(1)).join()).digest('hex').slice(0, 8);
    const info = {
      id: `p${pageIndex}-i${i}-${mark}`,
      ...box,
      rotation: normAngle((Math.atan2(ux[1], ux[0]) * 180) / Math.PI),
      pixelWidth: pw,
      pixelHeight: ph,
      dpi: w > 0 ? Math.round((pw * (1 - c.l - c.r)) / (w / 72)) : 0,
      inForm: entry.container.kind === 'form',
    };
    const area = intersect(boundsOf([bl, br, tr, tl]), bounds);
    if ((Math.max(0, area[2] - area[0]) * Math.max(0, area[3] - area[1])) / (W * H) > 0.85) info.background = true;
    out.push({ entry, info, crop, flipH, flipV });
  });
  return out;
}

/** Sidik isi gambar: letak dan ukurannya saja tidak membedakan foto yang diganti dengan foto lain. */
function printOfImage({ inline, xo, container }) {
  let raw = null;
  try {
    raw = inline ? null : xo.readRawStream();
    return crypto.createHash('sha1').update(raw ? raw.asUint8Array() : container.bytes.subarray(inline.dataStart, inline.dataEnd)).digest('base64');
  } catch {
    return ''; // gambar rusak
  } finally {
    destroyQuietly(raw);
  }
}

/** Gambar sebaris menjadi XObject biasa supaya bisa dibaca MuPDF. */
function inlineToStream(pdfDoc, entry) {
  const { dict, dataStart, dataEnd } = entry.inline;
  const full = (v, key) => {
    if (v instanceof Name) {
      if (key === 'ColorSpace') {
        const r = entry.container.lookup('ColorSpace', v.n);
        if (r) return r;
      }
      return pdfDoc.newName(INLINE_NAMES[v.n] || v.n);
    }
    if (typeof v === 'number') return pdfDoc.newReal(v);
    if (v instanceof Op) return pdfDoc.newBoolean(v.o === 'true');
    if (v instanceof Str) return pdfDoc.newByteString(Uint8Array.from(v.b));
    if (Array.isArray(v)) {
      const a = pdfDoc.newArray();
      v.forEach((x) => a.push(full(x, key)));
      return a;
    }
    if (v instanceof Map) {
      const d = pdfDoc.newDictionary();
      v.forEach((x, k) => d.put(k, full(x, k)));
      return d;
    }
    return pdfDoc.newNull();
  };
  const head = pdfDoc.newDictionary();
  head.put('Type', pdfDoc.newName('XObject'));
  head.put('Subtype', pdfDoc.newName('Image'));
  for (const [k, v] of dict) {
    if (k === 'Length' || k === 'L') continue;
    if (['Width', 'Height', 'BitsPerComponent'].includes(k)) head.put(k, pdfDoc.newInteger(Math.round(Number(v) || 0)));
    else head.put(k, full(v, k));
  }
  return pdfDoc.addRawStream(Buffer.from(entry.container.bytes.subarray(dataStart, dataEnd)), head);
}

/** PNG dari piksel 8 bit. Kompresi ringan: pratinjau harus cepat, ukurannya tidak penting. */
function encodePng(width, height, channels, samples, stride = width * channels, level = 1) {
  const raw = Buffer.allocUnsafe((width * channels + 1) * height);
  for (let y = 0, p = 0; y < height; y++) {
    raw[p++] = 0;
    raw.set(samples.subarray(y * stride, y * stride + width * channels), p);
    p += width * channels;
  }
  const chunk = (type, data) => {
    const b = Buffer.alloc(data.length + 12);
    b.writeUInt32BE(data.length, 0);
    b.write(type, 4, 'latin1');
    data.copy(b, 8);
    b.writeUInt32BE(zlib.crc32(b.subarray(4, data.length + 8)) >>> 0, data.length + 8);
    return b;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width, 0);
  head.writeUInt32BE(height, 4);
  head.set([8, { 1: 0, 3: 2, 4: 6 }[channels], 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', head), chunk('IDAT', zlib.deflateSync(raw, { level })), chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** Gambar dokumen → {bytes, ext, mime}. JPEG asli diserahkan utuh; lainnya menjadi PNG dengan transparansinya. */
function exportImage(mupdf, pdfDoc, ref) {
  const filter = ref.get('Filter');
  const names = filter.isName() ? [filter.asName()] : filter.isArray() ? Array.from({ length: filter.length }, (_, i) => (filter.get(i).isName() ? filter.get(i).asName() : '')) : [];
  const cs = ref.get('ColorSpace');
  const plain = cs.isName() && /^(DeviceRGB|DeviceGray)$/.test(cs.asName());
  const icc = cs.isArray() && cs.length > 1 && cs.get(0).isName() && cs.get(0).asName() === 'ICCBased' && [1, 3].includes(cs.get(1).get('N').asNumber());
  if (names.length === 1 && names[0] === 'DCTDecode' && (plain || icc) && ref.get('SMask').isNull() && ref.get('Mask').isNull() && ref.get('Decode').isNull()) {
    const buf = ref.readRawStream();
    try {
      return { bytes: Buffer.from(buf.asUint8Array()), ext: '.jpg', mime: 'image/jpeg' };
    } finally {
      destroyQuietly(buf);
    }
  }
  let img = null;
  let px = null;
  let rgb = null;
  let mask = null;
  let mpx = null;
  try {
    img = pdfDoc.loadImage(ref);
    const stencil = img.getImageMask();
    px = img.toPixmap();
    const [w, h] = [px.getWidth(), px.getHeight()];
    const out = Buffer.alloc(w * h * 4, 255);
    if (stencil) {
      const n = px.getNumberOfComponents() + (px.getAlpha() && !px.getNumberOfComponents() ? 1 : 0);
      const s = px.getPixels();
      const stride = px.getStride();
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) out.set([0, 0, 0, s[y * stride + x * Math.max(1, n)]], (y * w + x) * 4);
    } else {
      rgb = px.convertToColorSpace(mupdf.ColorSpace.DeviceRGB, false);
      const s = rgb.getPixels();
      const stride = rgb.getStride();
      const n = stride / w >= 4 && rgb.getAlpha() ? 4 : 3;
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const a = y * stride + x * n;
          const b = (y * w + x) * 4;
          out[b] = s[a];
          out[b + 1] = s[a + 1];
          out[b + 2] = s[a + 2];
        }
      }
      mask = img.getMask();
      if (mask) {
        mpx = mask.toPixmap();
        const [mw, mh, ms] = [mpx.getWidth(), mpx.getHeight(), mpx.getStride()];
        const m = mpx.getPixels();
        const step = Math.max(1, Math.round(ms / mw));
        for (let y = 0; y < h; y++) {
          const my = Math.min(mh - 1, Math.floor((y * mh) / h)) * ms;
          for (let x = 0; x < w; x++) out[(y * w + x) * 4 + 3] = m[my + Math.min(mw - 1, Math.floor((x * mw) / w)) * step];
        }
      }
    }
    return { bytes: encodePng(w, h, 4, out, w * 4, 6), ext: '.png', mime: 'image/png' };
  } finally {
    destroyQuietly(mpx, mask, rgb, px, img);
  }
}

// ============================================================================
// 12. SESI PRATINJAU
// ============================================================================
let session = null;
let sessionTimer = null;
const SESSION_IDLE_MS = 3 * 60 * 1000;

/** Dokumen yang tetap terbuka di antara panggilan, sehingga pratinjau tidak membuka dan membaca ulang file setiap kali. */
function openSession(mupdf, filePath, password) {
  let mark = '';
  try {
    const st = fs.statSync(filePath);
    mark = `${st.size}|${st.mtimeMs}`;
  } catch {
    // file hilang: pembukaan di bawah memberi pesan yang tepat
  }
  const key = `${filePath}|${mark}|${password || ''}`;
  if (!session || session.key !== key || session.dead) {
    const old = session;
    session = null;
    if (old) retire(old);
    const doc = new EditorDoc(mupdf, filePath, password);
    doc.key = key;
    doc.bank = new FontBank(mupdf, doc.pdf, true);
    session = doc;
  }
  session.uses++;
  clearTimeout(sessionTimer);
  return session;
}
function retire(doc) {
  doc.dead = true;
  if (doc.uses <= 0) doc.destroy();
}
function closeSession(doc) {
  doc.uses--;
  if (doc.dead && doc.uses <= 0) doc.destroy();
  if (session === doc && doc.dead) session = null;
  clearTimeout(sessionTimer);
  sessionTimer = setTimeout(() => {
    if (!session || session.uses > 0) return;
    const old = session;
    session = null;
    retire(old);
  }, SESSION_IDLE_MS);
  sessionTimer.unref?.();
}

/** Kegagalan untuk pengguna: pesan teknis MuPDF/Node tidak pernah diteruskan mentah. */
function failed(err, fallback) {
  const message = String(err?.message || '');
  const technical = !message || !/^["A-Z]/.test(message) || ['TypeError', 'RangeError', 'ReferenceError', 'RuntimeError', 'SyntaxError'].includes(err?.name) || (err?.code && /^E[A-Z]+$/.test(err.code));
  if (technical) core.reportError('pdf-editor-engine', err);
  return core.failure(technical ? { code: err?.code, message: /memory|grow|alloc/i.test(message) ? `${fallback} Memori tidak cukup untuk dokumen ini.` : fallback } : err, fallback);
}

function renderPage(mupdf, pdfDoc, pageIndex, maxEdge) {
  let page = null;
  let px = null;
  try {
    page = pdfDoc.loadPage(pageIndex);
    const b = page.getBounds();
    const scale = clamp(maxEdge / Math.max(1, b[2] - b[0], b[3] - b[1]), 0.05, 8);
    px = core.pagePixmap(mupdf, page, mupdf.Matrix.scale(scale, scale), mupdf.ColorSpace.DeviceRGB);
    const png = encodePng(px.getWidth(), px.getHeight(), 3, px.getPixels(), px.getStride());
    return `data:image/png;base64,${png.toString('base64')}`;
  } finally {
    destroyQuietly(px, page);
  }
}

const pause = () => new Promise(setImmediate);

// ============================================================================
// 13. API
// ============================================================================
function getAvailableFonts() {
  try {
    return { ok: true, ...fontCatalog.getAvailableFontsForUI() };
  } catch (err) {
    return failed(err, 'Daftar font tidak bisa dibaca.');
  }
}

/**
 * Teks halaman yang bisa disunting.
 *  - satu halaman (`pageIndex`): `lines` (bentuk lama) dan `paragraphs`.
 *  - banyak halaman (`pageIndexes`): `{ok, pages:[{pageIndex, paragraphs, isLikelyScanned}]}`.
 */
async function extractEditableTextLines({ filePath, password = '', pageIndex = 0, pageIndexes = null } = {}, onProgress) {
  let doc = null;
  let page = null;
  try {
    const mupdf = await getMuPDF();
    doc = openSession(mupdf, filePath, password);
    if (Array.isArray(pageIndexes)) {
      const pages = [];
      for (const [n, raw] of pageIndexes.entries()) {
        const idx = doc.checkPage(raw);
        const p = doc.pdf.loadPage(idx);
        try {
          const model = doc.model(p, idx, false);
          pages.push({ pageIndex: idx, paragraphs: [...model.paragraphs, ...doc.scans(p, idx, model)].map(describeParagraph), isLikelyScanned: model.paragraphs.length === 0 });
        } finally {
          destroyQuietly(p);
        }
        if (pageIndexes.length > 1) {
          onProgress?.({ current: n + 1, total: pageIndexes.length, stage: 'read', message: `Membaca halaman ${idx + 1}…` });
          if (n % 8 === 7) await pause();
        }
      }
      return { ok: true, pageCount: doc.pageCount, pages };
    }
    const idx = doc.checkPage(pageIndex);
    page = doc.pdf.loadPage(idx);
    const model = doc.model(page, idx, true);
    const { pageW, pageH, segments } = walkPageTextSegments(page, idx);
    return {
      ok: true,
      pageIndex: idx,
      pageCount: doc.pageCount,
      pageWidthPt: pageW,
      pageHeightPt: pageH,
      isLikelyScanned: segments.length === 0,
      lines: segments.map(({ minX, minY, maxX, maxY, baselineY, ...line }) => line),
      paragraphs: [...model.paragraphs, ...doc.scans(page, idx, model)].map(describeParagraph),
    };
  } catch (err) {
    return failed(err, 'Gagal membaca lapisan teks PDF.');
  } finally {
    destroyQuietly(page);
    if (doc) closeSession(doc);
  }
}

async function listPageImages({ filePath, password = '', pageIndex = 0 } = {}) {
  let doc = null;
  let page = null;
  try {
    const mupdf = await getMuPDF();
    doc = openSession(mupdf, filePath, password);
    const idx = doc.checkPage(pageIndex);
    page = doc.pdf.loadPage(idx);
    const model = doc.model(page, idx, true);
    return { ok: true, pageIndex: idx, images: describeImages(model, page.getBounds(), idx).map((x) => ({ ...x.info, print: printOfImage(x.entry) })) };
  } catch (err) {
    return failed(err, 'Gagal membaca gambar di halaman ini.');
  } finally {
    destroyQuietly(page);
    if (doc) closeSession(doc);
  }
}

async function extractPageImage({ filePath, password = '', pageIndex = 0, imageId, outputPath = null } = {}) {
  let doc = null;
  let page = null;
  let temp = null;
  try {
    const mupdf = await getMuPDF();
    doc = openSession(mupdf, filePath, password);
    const idx = doc.checkPage(pageIndex);
    page = doc.pdf.loadPage(idx);
    const hit = describeImages(doc.model(page, idx, true), page.getBounds(), idx).find((x) => x.info.id === imageId);
    if (!hit) throw new Error('Gambar tidak ditemukan di halaman ini. Muat ulang halaman lalu coba lagi.');
    let ref = hit.entry.xo;
    if (hit.entry.inline) {
      temp = inlineToStream(doc.pdf, hit.entry);
      ref = temp;
    }
    const image = exportImage(mupdf, doc.pdf, ref);
    if (!outputPath) return { ok: true, dataUrl: `data:${image.mime};base64,${image.bytes.toString('base64')}`, mime: image.mime };
    // Isi dan ekstensi harus cocok: file .jpg berisi PNG ditolak sebagian aplikasi.
    const wanted = path.extname(outputPath).toLowerCase();
    const match = wanted === image.ext || (wanted === '.jpeg' && image.ext === '.jpg');
    const target = match ? outputPath : path.join(path.dirname(outputPath), path.basename(outputPath, path.extname(outputPath)) + image.ext);
    const finalPath = match ? target : core.buildUniquePath(target);
    core.writeFileAtomically(finalPath, image.bytes);
    const result = { ok: true, outputPath: finalPath, outputFileName: path.basename(finalPath), outputSize: image.bytes.length };
    if (!match && wanted) result.warnings = [`Gambar disimpan sebagai ${image.ext.slice(1).toUpperCase()} karena itu format aslinya yang tidak mengurangi mutu.`];
    return result;
  } catch (err) {
    return failed(err, 'Gagal mengambil gambar dari halaman ini.');
  } finally {
    if (temp) {
      try {
        doc.pdf.deleteObject(temp.asIndirect());
      } catch {
        // objek sementara
      }
    }
    destroyQuietly(page);
    if (doc) closeSession(doc);
  }
}

const finalWarnings = (list) => {
  const all = [...new Set(list)];
  const out = all.length > 20 ? [...all.slice(0, 20), `… dan ${all.length - 20} peringatan serupa lainnya.`] : all;
  return out.length ? { warnings: out } : {};
};

async function previewEdits({ filePath, password, edits, previewPageIndex, previewMaxEdge }) {
  let doc = null;
  let page = null;
  try {
    const mupdf = await getMuPDF();
    doc = openSession(mupdf, filePath, password);
    const idx = doc.checkPage(previewPageIndex ?? edits[0]?.pageIndex ?? 0);
    const { bank } = doc;
    bank.substituted.clear();
    bank.lacking.clear();
    bank.missing.clear();
    page = doc.pdf.loadPage(idx);
    const editor = new PageEditor(doc, bank, page, idx, { model: doc.model(page, idx, true) });
    const boxes = {};
    const warnings = [];
    edits.forEach((ed, i) => {
      if (Math.trunc(finiteOr(ed?.pageIndex, 0)) !== idx) return;
      try {
        const box = editor.apply(ed);
        if (box) boxes[ed.id ?? i] = box;
      } catch (err) {
        warnings.push(failed(err, `Suntingan "${ed?.type}" tidak bisa ditampilkan.`).error);
      }
    });
    let restore = null;
    let previewDataUrl;
    try {
      restore = editor.finish();
      previewDataUrl = renderPage(mupdf, doc.pdf, idx, clamp(finiteOr(previewMaxEdge, 1600), 64, 6000));
    } catch (err) {
      doc.dead = true; // keadaan halaman tidak pasti: jangan dipakai lagi
      throw err;
    } finally {
      restore?.();
    }
    if (++doc.previews > 400) doc.dead = true;
    return { ok: true, previewDataUrl, previewPageIndex: idx, boxes, ...finalWarnings([...warnings, ...editor.warnings, ...bank.warnings()]) };
  } catch (err) {
    return failed(err, 'Gagal membuat pratinjau halaman.');
  } finally {
    destroyQuietly(page);
    if (doc) closeSession(doc);
  }
}

/**
 * Terapkan suntingan. `expected` { size, mtimeMs }: file tujuan hanya ditimpa bila masih yang itu; yang disimpan pihak lain selagi
 * hasilnya disiapkan tidak boleh hilang.
 * Kotak norm + `rotation` selalu berarti: kotak tegak yang diputar searah jarum jam di titik tengahnya.
 */
async function applyCanvasEdits(payload = {}, onProgress) {
  const { filePath, password = '', outputPath = null, expected = null, previewOnly = false } = payload;
  const edits = Array.isArray(payload.edits) ? payload.edits.filter(Boolean) : [];
  if (previewOnly) return previewEdits({ ...payload, password, edits });
  if (!edits.length) return { ok: false, error: 'Belum ada perubahan (teks/anotasi/gambar) untuk disimpan.' };
  let doc = null;
  try {
    const mupdf = await getMuPDF();
    doc = new EditorDoc(mupdf, filePath, password);
    doc.bank = new FontBank(mupdf, doc.pdf, false);
    const byPage = new Map();
    for (const ed of edits) {
      const i = doc.checkPage(ed.pageIndex);
      if (!byPage.has(i)) byPage.set(i, []);
      byPage.get(i).push(ed);
    }
    const warnings = [];
    let done = 0;
    for (const [idx, list] of byPage) {
      const page = doc.pdf.loadPage(idx);
      try {
        const editor = new PageEditor(doc, doc.bank, page, idx, { model: doc.model(page, idx, false) });
        for (const ed of list) editor.apply(ed);
        editor.finish();
        warnings.push(...editor.warnings);
      } finally {
        destroyQuietly(page);
      }
      onProgress?.({ current: ++done, total: byPage.size, stage: 'edit', message: `Menulis halaman ${idx + 1}…` });
      await pause();
    }
    doc.bank.finish();
    warnings.push(...doc.bank.warnings());
    const saved = core.savePdfDocument(doc.pdf, { outputPath, expected, fallbackPath: core.siblingPath(filePath, '_edited') });
    return {
      ok: true,
      ...saved,
      editCount: edits.length,
      pagesModified: byPage.size,
      previewDataUrl: safePreview(mupdf, doc.pdf, byPage.keys().next().value),
      ...finalWarnings([...warnings, ...(saved.warnings || [])]),
    };
  } catch (err) {
    return failed(err, 'Gagal menyimpan hasil edit PDF.');
  } finally {
    doc?.destroy();
  }
}

/** Gambar kecil hasil akhir. File sudah tersimpan, jadi kegagalan di sini tidak boleh dilaporkan sebagai gagal simpan. */
function safePreview(mupdf, pdfDoc, pageIndex) {
  try {
    return renderPage(mupdf, pdfDoc, pageIndex, 600);
  } catch {
    return null;
  }
}

// ============================================================================
// 14. CARI & GANTI
// ============================================================================
function buildSearch({ findText, caseSensitive, wholeWord, regex }) {
  let source = splitLigatures(String(findText));
  if (!regex) {
    source = cleanInput(source).replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+').replace(/['\u2018\u2019]/g, "['\u2018\u2019]").replace(/["\u201c\u201d]/g, '["\u201c\u201d]');
  }
  if (wholeWord) source = `(?<![\\p{L}\\p{N}_])(?:${source})(?![\\p{L}\\p{N}_])`;
  try {
    return new RegExp(source, `g${caseSensitive ? '' : 'i'}u`);
  } catch {
    if (regex) {
      try {
        return new RegExp(source, `g${caseSensitive ? '' : 'i'}`);
      } catch {
        // pesan di bawah
      }
    }
    throw new Error('Pola pencarian (regex) tidak valid. Periksa tanda kurung dan garis miring terbaliknya.');
  }
}

function findInParagraph(p, re) {
  const out = [];
  re.lastIndex = 0;
  for (let m = re.exec(p.text); m; m = re.exec(p.text)) {
    if (m[0]) out.push({ index: m.index, text: m[0], groups: m });
    else skipEmptyMatch(re, p.text);
  }
  return out;
}

/** "$1", "$&", "$<nama>" pada mode regex; di luar itu teks pengganti dipakai apa adanya. */
function expandReplacement(template, m, regex) {
  if (!regex) return template;
  return template.replace(/\$(\$|&|\d{1,2}|<([^>]+)>)/g, (all, key, name) => {
    if (key === '$') return '$';
    if (key === '&') return m.groups[0];
    if (name) return m.groups.groups?.[name] ?? '';
    return Number(key) < m.groups.length ? m.groups[Number(key)] ?? '' : all;
  });
}

function matchBox(p, bounds, index, length) {
  prepareParagraph(p);
  let [u0, v0, u1, v1] = [Infinity, Infinity, -Infinity, -Infinity];
  for (let i = index; i < index + length; i++) {
    const u = p.units[p.owner[i]];
    if (!u?.c) continue;
    u0 = Math.min(u0, u.c.pu);
    u1 = Math.max(u1, u.c.pu + u.c.adv);
    v0 = Math.min(v0, u.c.pv - ASCENT * u.c.size);
    v1 = Math.max(v1, u.c.pv + DESCENT * u.c.size);
  }
  if (!Number.isFinite(u0)) return p.box;
  const { cos, sin, angle } = p.group;
  return frameToNorm(bounds, [u0 * cos - v0 * sin, u0 * sin + v0 * cos], angle, u1 - u0, v1 - v0);
}

async function findAndReplaceText(payload = {}, onProgress) {
  const {
    filePath, password = '', findText = '', replaceText = '', caseSensitive = false, wholeWord = false, regex = false, pageRange = '', matchIds = null,
    previewOnly = false, textColor = null, outputPath = null,
  } = payload;
  if (!String(findText ?? '').trim()) return { ok: false, error: 'Masukkan teks lama yang ingin dicari dan diganti.' };
  let doc = null;
  let shared = false;
  try {
    const re = buildSearch({ findText, caseSensitive, wholeWord, regex });
    const mupdf = await getMuPDF();
    if (previewOnly) {
      doc = openSession(mupdf, filePath, password);
      shared = true;
    } else {
      doc = new EditorDoc(mupdf, filePath, password);
      doc.bank = new FontBank(mupdf, doc.pdf, false);
    }
    const pages = core.parsePageRange(pageRange, doc.pageCount);
    const wanted = Array.isArray(matchIds) ? new Set(matchIds) : null;
    const replacement = cleanInput(replaceText);
    const matches = [];
    const perPage = [];
    const warnings = [];
    let total = 0;
    let untouched = 0;
    for (const [n, idx] of pages.entries()) {
      const page = doc.pdf.loadPage(idx);
      try {
        const model = doc.model(page, idx, false);
        const bounds = page.getBounds();
        let editor = null;
        let count = 0;
        const scans = doc.scans(page, idx, model, (p) => findInParagraph(p, re).length > 0);
        for (const p of [...model.paragraphs, ...scans]) {
          const found = findInParagraph(p, re);
          if (p.marker && findInParagraph({ text: p.marker.text }, re).length) untouched++;
          if (!found.length) continue;
          if (previewOnly) {
            for (const m of found) {
              matches.push({
                id: `${p.id}@${m.index}`, pageIndex: idx, before: p.text.slice(Math.max(0, m.index - 40), m.index).replace(/\n/g, ' '), match: m.text,
                after: p.text.slice(m.index + m.text.length, m.index + m.text.length + 40).replace(/\n/g, ' '), ...matchBox(p, bounds, m.index, m.text.length),
              });
            }
            continue;
          }
          const chosen = wanted ? found.filter((m) => wanted.has(`${p.id}@${m.index}`)) : found;
          if (!chosen.length) continue;
          if (p.locked) {
            warnings.push(`Halaman ${idx + 1}: ${chosen.length} temuan tidak diganti. ${p.locked}`);
            continue;
          }
          prepareParagraph(p);
          const runs = [];
          const add = (text, style) => {
            if (!text) return;
            const last = runs[runs.length - 1];
            if (last && last.style === style) last.text += text;
            else runs.push({ ...style, text, style });
          };
          const copy = (from, to) => {
            for (let i = from; i < to; i++) add(p.chars[i], p.units[p.owner[i]].style);
          };
          let at = 0;
          for (const m of chosen) {
            copy(at, m.index);
            const base = p.units[p.owner[m.index]].style;
            add(expandReplacement(replacement, m, regex), textColor && !p.clip ? { ...base, color: normColor(textColor) } : base);
            at = m.index + m.text.length;
          }
          copy(at, p.chars.length);
          editor ||= new PageEditor(doc, doc.bank, page, idx, { model });
          editor.editParagraph(p, { runs: runs.map(({ style, ...r }) => r) });
          count += chosen.length;
        }
        if (editor) {
          editor.finish();
          warnings.push(...editor.warnings);
        }
        if (model.scanDraft.some((p) => !scans.includes(p) && findInParagraph(p, re).length)) {
          warnings.push(`Halaman ${idx + 1} adalah hasil pindai: teks yang cocok hanya ada di lapisan tersembunyi dan tidak terbaca di gambarnya, jadi tidak diganti.`);
        }
        if (model.unreadable) warnings.push(`Halaman ${idx + 1}: sebagian isi rusak dan tidak ikut diperiksa.`);
        if (count) {
          total += count;
          perPage.push({ pageNumber: idx + 1, count });
        }
      } finally {
        destroyQuietly(page);
      }
      onProgress?.({ current: n + 1, total: pages.length, stage: previewOnly ? 'search' : 'replace', message: `Memeriksa halaman ${idx + 1}…` });
      if (n % 8 === 7) await pause();
    }
    if (untouched) warnings.push(`${untouched} temuan di nomor/bulatan daftar tidak diganti.`);
    if (previewOnly) return { ok: true, totalMatches: matches.length, matches, ...finalWarnings(warnings) };
    if (!total) {
      if (wanted) return { ok: false, error: 'Temuan yang dipilih tidak ada lagi di dokumen ini. Ulangi pencarian.' };
      return { ok: false, error: `Teks "${findText}" tidak ditemukan di dalam PDF ini.${warnings.length ? ` ${[...new Set(warnings)].slice(0, 3).join(' ')}` : ''}` };
    }
    doc.bank.finish();
    const fontSubstitutions = [...doc.bank.lacking, ...doc.bank.substituted].map(([key, chars]) => ({ from: key.split('|')[0], to: key.split('|')[1], characters: [...chars].join('') }));
    warnings.push(...doc.bank.warnings());
    const saved = core.savePdfDocument(doc.pdf, { outputPath, fallbackPath: core.siblingPath(filePath, '_replaced') });
    return {
      ok: true,
      ...saved,
      totalReplaced: total,
      perPage,
      fontSubstitutions,
      previewDataUrl: safePreview(mupdf, doc.pdf, perPage[0].pageNumber - 1),
      ...finalWarnings([...warnings, ...(saved.warnings || [])]),
    };
  } catch (err) {
    return failed(err, 'Gagal melakukan cari & ganti teks.');
  } finally {
    if (doc && shared) closeSession(doc);
    else doc?.destroy();
  }
}

module.exports = {
  getAvailableFonts,
  extractEditableTextLines,
  applyCanvasEdits,
  findAndReplaceText,
  listPageImages,
  extractPageImage,
};
