// ============================================================================
// PDF → OFFICE — Word (.docx), Excel (.xlsx), PowerPoint (.pptx), dan HTML.
//
// Bagian 1-5 adalah satu penganalisis tata letak yang dipakai keempat keluaran: huruf, garis, dan gambar sebuah halaman
// dibaca dari daftar tampilannya, lalu disusun menjadi tabel, kolom, paragraf, judul, daftar, kepala/kaki halaman.
// Bagian 6-9 menulis hasilnya ke format masing-masing. Semua koordinat di sini titik (1/72 inci) dari kiri-atas
// halaman seperti yang ditampilkan, jadi rotasi dan CropBox sudah beres sebelum analisis dimulai.
// ============================================================================
const path = require('node:path');
const core = require('./pdf-core');
const fontCatalog = require('./font-catalog');

const { destroyQuietly, clamp } = core;
const nextTick = () => new Promise(setImmediate);
const median = (list) => {
  if (!list.length) return 0;
  const s = [...list].sort((a, b) => a - b);
  return s[s.length >> 1];
};
const overlap = (a0, a1, b0, b1) => Math.min(a1, b1) - Math.max(a0, b0);
const hullOf = (list) => ({
  x0: Math.min(...list.map((i) => i.x0)),
  y0: Math.min(...list.map((i) => i.y0)),
  x1: Math.max(...list.map((i) => i.x1)),
  y1: Math.max(...list.map((i) => i.y1)),
});
const inside = (x, y, box, pad = 0) => x >= box.x0 - pad && x <= box.x1 + pad && y >= box.y0 - pad && y <= box.y1 + pad;

// ============================================================================
// 1. MEMBACA HALAMAN: huruf, garis, bidang, gambar, tautan
// ============================================================================
/** Huruf simbol (Wingdings/Symbol) memakai kode pribadi yang tidak ada gambarnya di font biasa. */
const SYMBOLS = {
  '\uf0b7': '•', '\uf0a7': '▪', '\uf0d8': '➢', '\uf0fc': '✓', '\uf076': '❖', '\uf0a8': '□', '\uf06f': '□', '\uf0fe': '☑',
  '\uf06e': '■', '\uf06c': '●', '\uf02d': '–', '\uf0e0': '→', '\uf0be': '—', '\uf0b0': '°', '\uf0b1': '±', '\uf0b4': '×',
};

/** XML menolak karakter kendali dan separuh pasangan pengganti; keduanya membuat file Office dianggap rusak. */
function cleanText(text) {
  return String(text ?? '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, '')
    .replace(/[\ud800-\udbff](?![\udc00-\udfff])|(^|[^\ud800-\udbff])[\udc00-\udfff]/g, '$1\ufffd');
}

function escapeXml(text) {
  return cleanText(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** Warna apa pun (termasuk CMYK, ICC, dan warna campuran khusus) menjadi "RRGGBB". */
function colorReader(mupdf) {
  return (space, color) => {
    if (!color?.length) return '000000';
    const type = space.getType?.();
    if (type === 'RGB' || type === 'Gray') return core.rgb01ToHex(color).slice(1).toUpperCase();
    const px = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, 1, 1], false);
    const dot = new mupdf.Path();
    let device = null;
    try {
      px.clear(255);
      dot.rect(0, 0, 1, 1);
      device = new mupdf.DrawDevice(mupdf.Matrix.identity, px);
      device.fillPath(dot, false, mupdf.Matrix.identity, space, color, 1);
      device.close();
      return Buffer.from(px.getPixels().slice(0, 3)).toString('hex').toUpperCase();
    } catch {
      return core.rgb01ToHex(color).slice(1).toUpperCase();
    } finally {
      destroyQuietly(device, dot, px);
    }
  };
}

const familyCache = new Map();
/** Huruf lapisan OCR tak terlihat (aplikasi ini, Tesseract, Acrobat): namanya tidak menggambarkan huruf di kertasnya. */
const OCR_LAYER_FONT = /PSPOcr|GlyphLess|Hidden(Horz|Vert)OCR|^([A-Z]{6}\+)?Invisible/i;

/** Nama font PDF → nama keluarga font Windows yang dikenal Office. */
function officeFamily(rawName, hints) {
  if (OCR_LAYER_FONT.test(rawName)) return 'Arial';
  const key = `${rawName}|${hints.mono}|${hints.serif}`;
  if (!familyCache.has(key)) {
    let family = 'Arial';
    try {
      family = fontCatalog.matchPdfFontToCatalog(rawName, hints).fontFamily || family;
    } catch {
      // katalog font tidak terbaca: pakai Arial
    }
    familyCache.set(key, cleanText(/^helvetica/i.test(family) ? 'Arial' : /^times ?roman/i.test(family) ? 'Times New Roman' : family));
  }
  return familyCache.get(key);
}

/** Huruf per baris MuPDF. Baris yang tidak mendatar ditandai sudutnya. */
function readTextLines(list, origin, k) {
  const st = list.toStructuredText('preserve-whitespace,preserve-spans');
  const styles = new Map();
  const fonts = new Map();
  const lines = [];
  let line = null;
  let unmapped = 0;
  let glyphs = 0;
  try {
    // walk() memotong kode di atas U+FFFF menjadi huruf lain (emoji, simbol matematika); asText() tidak.
    const full = [...st.asText()].filter((c) => c !== '\n');
    const astral = full.some((c) => c.length > 1) ? full : null;
    let at = 0;
    let aligned = true;
    st.walk({
      beginLine(_b, wmode, dir) {
        line = { dir, wmode, chars: [] };
      },
      onChar(c, o, font, size, q, color) {
        let ch = c;
        if (astral && aligned) {
          const real = astral[at++];
          if (real && (real.codePointAt(0) & 0xffff) === c.charCodeAt(0)) ch = real;
          else aligned = false;
        }
        ch = cleanText(SYMBOLS[ch] || ch);
        if (!ch) return;
        let f = fonts.get(font.pointer);
        if (!f) {
          const name = font.getName();
          f = {
            family: officeFamily(name, { mono: font.isMono(), serif: font.isSerif() }),
            bold: font.isBold() || /bold|black|heavy|semibold/i.test(name),
            italic: font.isItalic() || /italic|oblique/i.test(name),
          };
          fonts.set(font.pointer, f);
        }
        const pt = Math.round(size * k * 10) / 10;
        const hex = core.rgb01ToHex(color).slice(1).toUpperCase();
        const key = `${f.family}|${pt}|${f.bold}|${f.italic}|${hex}`;
        if (!styles.has(key)) styles.set(key, { key, font: f.family, size: pt, bold: f.bold, italic: f.italic, color: hex });
        const xs = [q[0], q[2], q[4], q[6]];
        const ys = [q[1], q[3], q[5], q[7]];
        if (!/\s/.test(ch)) {
          glyphs++;
          if (ch === '\ufffd' || /[\ue000-\uf8ff]/.test(ch)) unmapped++;
        }
        line.chars.push({
          c: /\s/.test(ch) ? ' ' : ch,
          x0: (Math.min(...xs) - origin[0]) * k,
          x1: (Math.max(...xs) - origin[0]) * k,
          y0: (Math.min(...ys) - origin[1]) * k,
          y1: (Math.max(...ys) - origin[1]) * k,
          ox: (o[0] - origin[0]) * k,
          base: (o[1] - origin[1]) * k,
          s: styles.get(key),
        });
      },
      endLine() {
        if (line?.chars.some((c) => c.c !== ' ')) lines.push(line);
        line = null;
      },
    });
  } finally {
    destroyQuietly(st);
  }
  return { lines, glyphs, unmapped };
}

/**
 * Lepas objek yang dipinjamkan MuPDF ke callback device SEKARANG, jangan menunggu pengumpul sampah: path kecil berada
 * di dalam memori daftar tampilan, jadi melepasnya setelah daftar itu hilang merusak memori. Shade malah tidak pernah
 * ditahan oleh pengikatnya, jadi ia hanya boleh dilupakan, bukan dilepas.
 */
function releaseArgs(args) {
  for (const o of args) {
    if (!o || typeof o.destroy !== 'function') continue;
    if (o.constructor.name === 'Shade') {
      o.constructor._finalizer?.unregister(o);
      o.pointer = 0;
    } else destroyQuietly(o);
  }
}

/** Gambar, garis, dan bidang berwarna dari daftar tampilan, dalam urutan digambar (z). */
function readGraphics(mupdf, list, origin, k, pageBox) {
  const colorOf = colorReader(mupdf);
  const g = { rules: [], fills: [], art: [], images: [], hiddenText: 0, shownText: 0 };
  const clips = [pageBox];
  let z = 0;
  let tile = 0;
  let maskBox = [];
  const local = (r) => ({ x0: (r[0] - origin[0]) * k, y0: (r[1] - origin[1]) * k, x1: (r[2] - origin[0]) * k, y1: (r[3] - origin[1]) * k });
  const cut = (box) => {
    const c = clips[clips.length - 1];
    return { x0: Math.max(box.x0, c.x0), y0: Math.max(box.y0, c.y0), x1: Math.min(box.x1, c.x1), y1: Math.min(box.y1, c.y1) };
  };
  const pushClip = (box) => clips.push(cut(box));
  const countGlyphs = (text) => {
    let n = 0;
    text.walk({ showGlyph() { n++; } });
    return n;
  };

  /** Pecah path menjadi garis mendatar/tegak, persegi panjang, dan sisanya (kurva, garis miring). */
  function addPath(p, ctm, color, alpha, stroke) {
    if (tile || alpha < 0.02) return;
    z++;
    const at = (x, y) => [(ctm[0] * x + ctm[2] * y + ctm[4] - origin[0]) * k, (ctm[1] * x + ctm[3] * y + ctm[5] - origin[1]) * k];
    const subs = [];
    let sub = null;
    let curved = false;
    const d = [];
    const f = (n) => Math.round(n * 100) / 100;
    p.walk({
      moveTo(x, y) { const q = at(x, y); sub = { pts: [q], closed: false }; subs.push(sub); d.push(`M${f(q[0])} ${f(q[1])}`); },
      lineTo(x, y) { const q = at(x, y); sub?.pts.push(q); d.push(`L${f(q[0])} ${f(q[1])}`); },
      curveTo(a, b, c, e, x, y) {
        curved = true;
        const [q1, q2, q3] = [at(a, b), at(c, e), at(x, y)];
        sub?.pts.push(q1, q2, q3);
        d.push(`C${f(q1[0])} ${f(q1[1])} ${f(q2[0])} ${f(q2[1])} ${f(q3[0])} ${f(q3[1])}`);
      },
      closePath() { if (sub) sub.closed = true; d.push('Z'); },
    });
    const scale = Math.sqrt(Math.abs(ctm[0] * ctm[3] - ctm[1] * ctm[2])) * k;
    const width = stroke ? Math.max(0.25, stroke.getLineWidth() * scale) : 0;
    const rules = [];
    const fills = [];
    let plain = !curved;
    const ruleOf = (a, b) => {
      const dx = Math.abs(a[0] - b[0]);
      const dy = Math.abs(a[1] - b[1]);
      if (dx < 0.05 && dy < 0.05) return true;
      if (dy <= 0.4) rules.push({ o: 'h', pos: (a[1] + b[1]) / 2, a: Math.min(a[0], b[0]), b: Math.max(a[0], b[0]), w: width, color, z });
      else if (dx <= 0.4) rules.push({ o: 'v', pos: (a[0] + b[0]) / 2, a: Math.min(a[1], b[1]), b: Math.max(a[1], b[1]), w: width, color, z });
      else return false;
      return true;
    };
    if (plain) {
      for (const s of subs) {
        if (!stroke) {
          const box = { x0: Math.min(...s.pts.map((q) => q[0])), y0: Math.min(...s.pts.map((q) => q[1])), x1: Math.max(...s.pts.map((q) => q[0])), y1: Math.max(...s.pts.map((q) => q[1])) };
          const onEdge = s.pts.every(([x, y]) => (Math.abs(x - box.x0) < 0.3 || Math.abs(x - box.x1) < 0.3) && (Math.abs(y - box.y0) < 0.3 || Math.abs(y - box.y1) < 0.3));
          if (!onEdge) { plain = false; break; }
          const c = cut(box);
          const w = c.x1 - c.x0;
          const h = c.y1 - c.y0;
          if (w <= 0 || h <= 0) continue;
          if (h <= 3 && w > h * 1.5) rules.push({ o: 'h', pos: (c.y0 + c.y1) / 2, a: c.x0, b: c.x1, w: h, color, z });
          else if (w <= 3 && h > w * 1.5) rules.push({ o: 'v', pos: (c.x0 + c.x1) / 2, a: c.y0, b: c.y1, w, color, z });
          else if (w > 3 || h > 3) fills.push({ ...c, color, alpha, z });
        } else {
          const pts = s.closed ? [...s.pts, s.pts[0]] : s.pts;
          for (let i = 1; i < pts.length && plain; i++) plain = ruleOf(pts[i - 1], pts[i]);
          if (!plain) break;
        }
      }
    }
    if (plain) {
      const c = clips[clips.length - 1];
      for (const r of rules) {
        const [lo, hi, p0, p1] = r.o === 'h' ? [c.x0, c.x1, c.y0, c.y1] : [c.y0, c.y1, c.x0, c.x1];
        r.a = Math.max(r.a, lo);
        r.b = Math.min(r.b, hi);
        if (r.b > r.a && r.pos >= p0 - 1 && r.pos <= p1 + 1) g.rules.push(r);
      }
      g.fills.push(...fills);
      return;
    }
    const box = cut(local(p.getBounds(stroke || null, ctm)));
    if (box.x1 - box.x0 > 0.1 || box.y1 - box.y0 > 0.1) {
      g.art.push({ ...box, z, d: d.join(''), color, alpha, stroke: width });
    }
  }
  function addImage(image, ctm, alpha, mask = null) {
    if (tile) return;
    z++;
    const pts = [[0, 0], [1, 0], [0, 1], [1, 1]].map(([x, y]) => [ctm[0] * x + ctm[2] * y + ctm[4], ctm[1] * x + ctm[3] * y + ctm[5]]);
    const full = local([Math.min(...pts.map((q) => q[0])), Math.min(...pts.map((q) => q[1])), Math.max(...pts.map((q) => q[0])), Math.max(...pts.map((q) => q[1]))]);
    const box = cut(full);
    if (box.x1 - box.x0 < 0.5 || box.y1 - box.y0 < 0.5 || alpha < 0.02) return destroyQuietly(image);
    g.images.push({ ...box, z, parts: [{ image, ctm, alpha, mask, dpp: Math.max(image.getWidth() / Math.max(1, full.x1 - full.x0), image.getHeight() / Math.max(1, full.y1 - full.y0)) }] });
  }

  const device = new mupdf.Device({
    fillPath(p, _eo, ctm, cs, color, alpha) { addPath(p, ctm, colorOf(cs, color), alpha, null); destroyQuietly(p); },
    strokePath(p, stroke, ctm, cs, color, alpha) { addPath(p, ctm, colorOf(cs, color), alpha, stroke); destroyQuietly(p, stroke); },
    clipPath(p, _eo, ctm) { pushClip(local(p.getBounds(null, ctm))); destroyQuietly(p); },
    clipStrokePath(p, stroke, ctm) { pushClip(local(p.getBounds(stroke, ctm))); destroyQuietly(p, stroke); },
    clipText(t) { pushClip(clips[clips.length - 1]); destroyQuietly(t); },
    clipStrokeText(t, s) { pushClip(clips[clips.length - 1]); destroyQuietly(t, s); },
    clipImageMask(image) { pushClip(clips[clips.length - 1]); destroyQuietly(image); },
    popClip() { if (clips.length > 1) clips.pop(); },
    beginMask(area) { maskBox.push(local(area)); },
    endMask() { pushClip(maskBox.pop() || pageBox); },
    fillText(t) { if (!tile) g.shownText += countGlyphs(t); destroyQuietly(t); },
    strokeText(t, s) { if (!tile) g.shownText += countGlyphs(t); destroyQuietly(t, s); },
    ignoreText(t) { g.hiddenText += countGlyphs(t); destroyQuietly(t); },
    fillShade(shade) { releaseArgs([shade]); if (!tile) g.art.push({ ...clips[clips.length - 1], z: ++z, shade: true }); },
    fillImage(image, ctm, alpha) { addImage(image, ctm, alpha); },
    fillImageMask(image, ctm, cs, color, alpha) { addImage(image, ctm, alpha, { cs, color }); },
    beginTile(area, _view, _xs, _ys, ctm) {
      if (!tile) g.art.push({ ...cut(local(mupdf.Rect ? mupdf.Rect.transform(area, ctm) : area)), z: ++z, shade: true });
      tile++;
      return 0;
    },
    endTile() { tile--; },
  });
  try {
    list.run(device, mupdf.Matrix.identity);
    device.close();
  } finally {
    destroyQuietly(device);
  }
  return g;
}

/** Gambar satu atau beberapa potong gambar (hasil pindai sering dipotong-potong) menjadi satu berkas. */
function renderImage(mupdf, img, origin, k) {
  const w = img.x1 - img.x0;
  const h = img.y1 - img.y0;
  const dpp = clamp(Math.max(...img.parts.map((p) => p.dpp)), 1, 6);
  const s = Math.min(dpp, 4000 / Math.max(w, h), Math.sqrt(12e6 / (w * h)));
  const box = [0, 0, Math.max(1, Math.round(w * s)), Math.max(1, Math.round(h * s))];
  const M = mupdf.Matrix;
  const toPx = M.concat(M.translate(-origin[0] - img.x0 / k, -origin[1] - img.y0 / k), M.scale(box[2] / (w / k), box[3] / (h / k)));
  const px = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, box, true);
  let device = null;
  let flat = null;
  try {
    px.clear();
    device = new mupdf.DrawDevice(M.identity, px);
    for (const p of img.parts) {
      const ctm = M.concat(p.ctm, toPx);
      if (p.mask) device.fillImageMask(p.image, ctm, p.mask.cs, p.mask.color, p.alpha);
      else device.fillImage(p.image, ctm, p.alpha);
    }
    device.close();
    const a = px.getPixels();
    const stride = px.getStride();
    let opaque = true;
    const colors = new Set();
    for (let y = 0; y < box[3]; y++) {
      const edgeY = y === 0 || y === box[3] - 1;
      for (let x = 0; x < box[2]; x++) {
        const i = y * stride + x * 4;
        // Tepi gambar selalu sedikit tembus karena pembulatan; itu bukan transparansi sungguhan.
        if (a[i + 3] < 250 && !edgeY && x > 0 && x < box[2] - 1) opaque = false;
        if (colors.size < 5000) colors.add((a[i] << 16) | (a[i + 1] << 8) | a[i + 2]);
      }
      if (!opaque && colors.size >= 5000) break;
    }
    if (!opaque) return { data: Buffer.from(px.asPNG()), mime: 'image/png' };
    flat = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, box, false);
    flat.clear(255);
    const onWhite = new mupdf.DrawDevice(M.identity, flat);
    for (const p of img.parts) {
      const ctm = M.concat(p.ctm, toPx);
      if (p.mask) onWhite.fillImageMask(p.image, ctm, p.mask.cs, p.mask.color, p.alpha);
      else onWhite.fillImage(p.image, ctm, p.alpha);
    }
    onWhite.close();
    destroyQuietly(onWhite);
    const png = Buffer.from(flat.asPNG());
    if (colors.size < 5000 || png.length < 60000) return { data: png, mime: 'image/png' };
    const jpg = Buffer.from(flat.asJPEG(92, false));
    return jpg.length < png.length * 0.8 ? { data: jpg, mime: 'image/jpeg' } : { data: png, mime: 'image/png' };
  } finally {
    destroyQuietly(device, flat, px);
  }
}

/** Potret sebuah bagian halaman. `withText:false` + `transparent` dipakai untuk hiasan yang ditaruh di belakang teks. */
function renderRegion(mupdf, list, box, origin, k, { scale = 3, withText = true, transparent = false, only = null } = {}) {
  const w = Math.max(1, box.x1 - box.x0);
  const h = Math.max(1, box.y1 - box.y0);
  const s = Math.min(scale, 4000 / Math.max(w, h), Math.sqrt(12e6 / (w * h)));
  const size = [0, 0, Math.max(1, Math.round(w * s)), Math.max(1, Math.round(h * s))];
  const M = mupdf.Matrix;
  const m = M.concat(M.translate(-origin[0] - box.x0 / k, -origin[1] - box.y0 / k), M.scale(size[2] / (w / k), size[3] / (h / k)));
  const px = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, size, transparent);
  let draw = null;
  let filter = null;
  try {
    if (transparent) px.clear();
    else px.clear(255);
    draw = new mupdf.DrawDevice(M.identity, px);
    if (withText) list.run(draw, m);
    else {
      let n = 0;
      const allow = () => !only || only.has(n);
      // Nomor urut di sini harus sama dengan `z` di readGraphics agar hanya hiasan terpilih yang tergambar.
      let tile = 0;
      const pass = (name, when = () => true) => (...args) => {
        try {
          if (when()) draw[name](...args);
        } finally {
          releaseArgs(args);
        }
      };
      const item = (name) => pass(name, () => {
        if (!tile) n++;
        return allow();
      });
      const painted = (name) => (...args) => (args[args.length - 1] < 0.02 && !tile ? releaseArgs(args) : item(name)(...args));
      const skip = (...args) => {
        if (!tile) n++;
        releaseArgs(args);
      };
      filter = new mupdf.Device({
        fillPath: painted('fillPath'),
        strokePath: painted('strokePath'),
        fillShade: item('fillShade'),
        fillImage: skip,
        fillImageMask: skip,
        beginTile(...args) {
          if (!tile) n++;
          tile++;
          draw.beginTile(...args);
          return 0;
        },
        endTile() {
          tile--;
          draw.endTile();
        },
        ...Object.fromEntries(['clipPath', 'clipStrokePath', 'clipText', 'clipStrokeText', 'clipImageMask', 'popClip', 'beginMask', 'endMask', 'beginGroup', 'endGroup'].map((name) => [name, pass(name)])),
      });
      list.run(filter, m);
      filter.close();
    }
    draw.close();
    return { data: Buffer.from(px.asPNG()), mime: 'image/png' };
  } finally {
    destroyQuietly(filter, draw, px);
  }
}

// ============================================================================
// 2. HURUF → POTONGAN BARIS
// ============================================================================
/** Potongan baris: huruf yang bersambung tanpa celah lebar. Celah selebar ±1 huruf berarti kolom atau tab lain. */
function makeSeg(chars) {
  const weight = new Map();
  for (const c of chars) if (c.c !== ' ' && !c.img) weight.set(c.s.size, (weight.get(c.s.size) || 0) + 1);
  const size = [...weight].sort((a, b) => b[1] - a[1] || b[0] - a[0])[0]?.[0] || chars[0].s.size;
  const main = chars.filter((c) => c.c !== ' ' && c.s.size === size);
  return { ...hullOf(chars), chars, size, base: median((main.length ? main : chars).map((c) => c.base)) };
}

function trimChars(chars) {
  let a = 0;
  let b = chars.length;
  while (a < b && chars[a].c === ' ') a++;
  while (b > a && chars[b - 1].c === ' ') b--;
  return chars.slice(a, b);
}

const spaceAfter = (c, next) => ({ ...c, c: ' ', x0: c.x1, x1: Math.max(c.x1, next?.x0 ?? c.x1), img: undefined });

function buildSegs(rawLines) {
  const segs = [];
  const rotated = [];
  for (const line of rawLines) {
    const [dx, dy] = line.dir;
    if (dx < 0.99 || line.wmode) {
      const chars = trimChars(line.chars);
      if (!chars.length) continue;
      rotated.push({
        ...hullOf(chars),
        chars,
        size: median(chars.map((c) => c.s.size)),
        angle: line.wmode ? 0 : (Math.atan2(dy, dx) * 180) / Math.PI,
        ox: chars[0].ox,
        oy: chars[0].base,
      });
      continue;
    }
    let cur = [];
    let prev = null;
    let gapSpace = false;
    const flush = () => {
      const t = trimChars(cur);
      if (t.length) segs.push(makeSeg(t));
      cur = [];
    };
    for (const c of line.chars) {
      if (c.c === ' ') {
        gapSpace = true;
        continue;
      }
      if (prev) {
        const size = Math.max(prev.s.size, c.s.size);
        const gap = c.x0 - prev.x1;
        if (gap > size * 1.02 || gap < -size * 1.5) flush();
        else if (gapSpace) cur.push(spaceAfter(prev, c));
      }
      cur.push(c);
      prev = c;
      gapSpace = false;
    }
    flush();
  }
  return { segs: joinStretched(joinSegs(dropDoubles(segs))), rotated };
}

/**
 * Baris rata kiri-kanan di kolom sempit: jarak antarkatanya lebar tetapi sama semua, dan kedua ujungnya tepat di tepi
 * baris tetangganya. Potongan seperti itu satu kalimat, bukan beberapa kolom.
 */
function joinStretched(segs) {
  const out = [];
  for (const row of rowsOf(segs)) {
    let list = row.segs;
    for (let i = 0; i < list.length - 1; i++) {
      for (let j = list.length - 1; j > i; j--) {
        const part = list.slice(i, j + 1);
        const { size } = part[0];
        const twin = segs.some((o) => Math.abs(o.x0 - part[0].x0) < 1.5 && Math.abs(o.x1 - list[j].x1) < 1.5 && Math.abs(o.base - row.base) > size * 0.8 && Math.abs(o.base - row.base) < size * 3 && o.chars.length > 12);
        if (!twin) continue;
        const chars = part.flatMap((s, n) => (n ? [spaceAfter(part[n - 1].chars[part[n - 1].chars.length - 1], s.chars[0]), ...s.chars] : s.chars));
        const ink = chars.filter((c) => c.c !== ' ');
        const gaps = ink.slice(1).map((c, n) => c.x0 - ink[n].x1).filter((g) => g > size * 0.2);
        const [lo, hi] = [Math.min(...gaps), Math.max(...gaps)];
        if (hi > size * 6 || hi - lo > Math.max(1.2, lo * 0.3)) continue;
        list = [...list.slice(0, i), makeSeg(chars), ...list.slice(j + 1)];
        break;
      }
    }
    out.push(...list);
  }
  return out;
}

/** Tebal palsu dibuat sebagian program dengan mencetak teks yang sama dua kali; cukup satu. */
function dropDoubles(segs) {
  const seen = new Map();
  return segs.filter((s) => {
    const key = `${textOf(s.chars)}|${s.size}`;
    const twins = seen.get(key) || [];
    if (twins.some((o) => Math.abs(o.x0 - s.x0) < 1 && Math.abs(o.base - s.base) < 1)) return false;
    seen.set(key, [...twins, s]);
    return true;
  });
}

/** Satukan potongan pada garis dasar yang sama yang sebenarnya satu kalimat (termasuk pangkat dan indeks). */
function joinSegs(segs) {
  const out = [];
  // "Nomor : …" yang titik duanya sejajar di beberapa baris adalah dua kolom, sedekat apa pun labelnya.
  const colons = segs.filter((s) => s.chars[0].c === ':');
  const isColumn = (s) => s.chars[0].c === ':' && colons.filter((o) => Math.abs(o.x0 - s.x0) < 1).length > 1;
  for (const s of [...segs].sort((a, b) => a.x0 - b.x0)) {
    let host = null;
    for (let i = isColumn(s) ? -1 : out.length - 1; i >= 0 && !host; i--) {
      const o = out[i];
      const big = Math.max(o.size, s.size);
      const gap = s.x0 - o.x1;
      if (gap > big * 0.6 || gap < -big * 0.35) continue;
      const same = Math.abs(o.base - s.base) <= big * 0.12;
      const script =
        Math.min(o.size, s.size) <= big * 0.82 &&
        gap < big * 0.25 &&
        overlap(o.y0, o.y1, s.y0, s.y1) > Math.min(o.y1 - o.y0, s.y1 - s.y0) * 0.45;
      if (same || script) host = o;
    }
    if (!host) {
      out.push({ ...s });
      continue;
    }
    const last = host.chars[host.chars.length - 1];
    const chars = [...host.chars];
    if (s.x0 - last.x1 > Math.max(host.size, s.size) * 0.14) chars.push(spaceAfter(last, s.chars[0]));
    Object.assign(host, makeSeg([...chars, ...s.chars]));
  }
  return out;
}

const textOf = (chars) => chars.map((c) => (c.img ? '' : c.c)).join('');

// ============================================================================
// 3. TABEL BERGARIS
// ============================================================================
/** Sambung garis yang segaris dan berdekatan: Word dan browser menggambar bingkai per sel. */
function mergeRules(rules) {
  const out = [];
  for (const o of ['h', 'v']) {
    const groups = [];
    for (const r of rules.filter((x) => x.o === o).sort((a, b) => a.pos - b.pos)) {
      const g = groups[groups.length - 1];
      if (g && r.pos - g.pos <= 1.2) {
        g.items.push(r);
        g.pos = r.pos;
      } else groups.push({ pos: r.pos, items: [r] });
    }
    for (const g of groups) {
      let cur = null;
      for (const r of g.items.sort((a, b) => a.a - b.a)) {
        if (cur && r.a <= cur.b + 1.6) {
          cur.b = Math.max(cur.b, r.b);
          cur.parts.push(r);
        } else {
          cur = { o, a: r.a, b: r.b, parts: [r] };
          out.push(cur);
        }
      }
    }
  }
  for (const r of out) {
    const longest = r.parts.reduce((m, p) => (p.b - p.a > m.b - m.a ? p : m));
    r.pos = median(r.parts.map((p) => p.pos));
    r.w = longest.w;
    r.color = longest.color;
  }
  return out;
}

/** Kelompok garis mendatar dan tegak yang saling bertemu. */
function findGrids(rules) {
  const H = rules.filter((r) => r.o === 'h');
  const V = rules.filter((r) => r.o === 'v');
  const parent = new Map(rules.map((r) => [r, r]));
  const root = (r) => {
    while (parent.get(r) !== r) r = parent.get(r);
    return r;
  };
  const tol = 2.5;
  for (const h of H) {
    for (const v of V) {
      if (v.pos >= h.a - tol && v.pos <= h.b + tol && h.pos >= v.a - tol && h.pos <= v.b + tol) parent.set(root(h), root(v));
    }
  }
  const groups = new Map();
  for (const r of rules) {
    const k = root(r);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(r);
  }
  return [...groups.values()].filter((g) => g.some((r) => r.o === 'h') && g.some((r) => r.o === 'v'));
}

const uniquePositions = (values, tol = 2.5) => {
  const out = [];
  for (const v of [...values].sort((a, b) => a - b)) if (!out.length || v - out[out.length - 1] > tol) out.push(v);
  return out;
};

/**
 * Tabel yang selnya hanya dibatasi warna latar (gaya "zebra"): tepi bidang warna menjadi garis bayangan tanpa bingkai.
 * Butuh dua baris berwarna dengan tepi kolom yang sama; baris polos di antaranya ikut menjadi baris tabel.
 */
function fillGrids(fills, segs) {
  const rows = [];
  for (const f of fills.filter((q) => q.y1 - q.y0 > 6 && q.x1 - q.x0 > 6)) {
    const row = rows.find((r) => Math.abs(r.y0 - f.y0) < 1.5 && Math.abs(r.y1 - f.y1) < 1.5);
    if (row) row.cells.push(f);
    else rows.push({ y0: f.y0, y1: f.y1, cells: [f] });
  }
  const grids = [];
  for (const row of rows.sort((a, b) => a.y0 - b.y0)) {
    row.cells.sort((a, b) => a.x0 - b.x0);
    if (row.cells.some((c, i) => i > 0 && Math.abs(c.x0 - row.cells[i - 1].x1) > 3)) continue;
    const edges = uniquePositions(row.cells.flatMap((c) => [c.x0, c.x1]), 3.1);
    const last = grids[grids.length - 1];
    const between = last ? rowsOf(segs.filter((s) => s.y0 > last.rows[last.rows.length - 1].y1 - 2 && s.y1 < row.y0 + 2)) : [];
    const linked = last && (row.y0 - last.rows[last.rows.length - 1].y1 < 3 || between.some((r) => r.segs.length > 1));
    const fits = linked && Math.abs(last.edges[0] - edges[0]) < 3 && Math.abs(last.edges[last.edges.length - 1] - edges[edges.length - 1]) < 3 && row.y0 >= last.rows[last.rows.length - 1].y1 - 2 && row.y0 - last.rows[last.rows.length - 1].y1 < 150;
    if (fits) {
      last.rows.push(row);
      last.edges = uniquePositions([...last.edges, ...edges], 3.1);
    } else grids.push({ edges, rows: [row] });
  }
  // Kata yang melintasi batas kolom berarti sel gabungan; batas yang jatuh di jarak antarpotongan tidak.
  const crosses = (s, x) => s.x0 < x - 3 && s.x1 > x + 3 && !s.chars.some((c, i) => c.c !== ' ' && c.x0 >= x - 1 && s.chars[i - 1] && c.x0 - (s.chars[i - 1].c === ' ' ? s.chars[i - 2] : s.chars[i - 1]).x1 > s.size * 0.42);
  return grids.filter((g) => g.rows.length > 1 && g.edges.length > 2).map((g) => {
    const [x0, x1] = [g.edges[0], g.edges[g.edges.length - 1]];
    const bands = [];
    g.rows.forEach((r, i) => {
      const prev = g.rows[i - 1];
      if (prev && r.y0 - prev.y1 > 5) bands.push({ y0: prev.y1, y1: r.y0, cells: [] });
      bands.push(r);
    });
    // Baris polos terakhir di bawah bidang warna terakhir.
    const end = bands[bands.length - 1];
    const height = median(bands.map((b) => b.y1 - b.y0));
    const tail = segs.filter((s) => s.y0 > end.y1 - 2 && s.y1 < end.y1 + height * 1.15 && s.x0 >= x0 - 2 && s.x1 <= x1 + 2);
    if (tail.length > 1 && bands.length > 2 && rowsOf(tail)[0].segs.length > 1 && !tail.some((s) => BULLET.test(s.chars[0].c) || g.edges.some((x) => crosses(s, x)))) bands.push({ y0: end.y1, y1: end.y1 + height, cells: [] });
    const rules = [];
    const soft = { w: 0, color: '000000', parts: [], soft: true };
    bands.forEach((b, i) => {
      rules.push({ o: 'h', pos: b.y0, a: x0, b: x1, ...soft });
      if (i === bands.length - 1) rules.push({ o: 'h', pos: b.y1, a: x0, b: x1, ...soft });
      for (const x of g.edges) {
        const crossed = b.cells.some((c) => c.x0 < x - 3 && c.x1 > x + 3) || segs.some((s) => crosses(s, x) && (s.y0 + s.y1) / 2 > b.y0 && (s.y0 + s.y1) / 2 < b.y1);
        if (!crossed) rules.push({ o: 'v', pos: x, a: b.y0, b: b.y1, ...soft });
      }
    });
    return rules;
  });
}

/**
 * Kisi garis → tabel dengan sel gabungan. Batas antarsel yang tidak bergaris berarti kedua sel itu satu.
 * null bila kisi itu bukan tabel (grafik, bingkai halaman, kotak centang).
 */
function gridToTable(group, segs, page) {
  const H = group.filter((r) => r.o === 'h');
  const V = group.filter((r) => r.o === 'v');
  const xsRaw = V.map((r) => r.pos);
  const ysRaw = H.map((r) => r.pos);
  const left = Math.min(...H.map((r) => r.a));
  const right = Math.max(...H.map((r) => r.b));
  const top = Math.min(...V.map((r) => r.a));
  const bottom = Math.max(...V.map((r) => r.b));
  // Tabel tanpa garis tepi luar tetap punya kolom pertama dan terakhir.
  if (left < Math.min(...xsRaw) - 8) xsRaw.push(left);
  if (right > Math.max(...xsRaw) + 8) xsRaw.push(right);
  if (top < Math.min(...ysRaw) - 8) ysRaw.push(top);
  if (bottom > Math.max(...ysRaw) + 8) ysRaw.push(bottom);
  const xs = uniquePositions(xsRaw);
  const ys = uniquePositions(ysRaw);
  const nc = xs.length - 1;
  const nr = ys.length - 1;
  if (nc < 1 || nr < 1 || nc * nr > 40000) return null;
  const cover = (list, pos, a, b) => {
    let len = 0;
    for (const r of list) if (Math.abs(r.pos - pos) <= 2.6) len += Math.max(0, overlap(r.a, r.b, a, b));
    return len / Math.max(0.1, b - a);
  };
  const vWall = (i, r) => cover(V, xs[i], ys[r], ys[r + 1]) > 0.55;
  const hWall = (j, c) => cover(H, ys[j], xs[c], xs[c + 1]) > 0.55;
  const own = Array.from({ length: nr }, () => Array(nc).fill(null));
  for (let r = 0; r < nr; r++) {
    for (let c = 0; c < nc; c++) {
      if (own[r][c]) continue;
      let c1 = c;
      while (c1 + 1 < nc && !own[r][c1 + 1] && !vWall(c1 + 1, r)) c1++;
      let r1 = r;
      const open = (row) => {
        for (let i = c; i <= c1; i++) if (own[row][i] || hWall(row, i)) return false;
        for (let i = c; i < c1; i++) if (vWall(i + 1, row)) return false;
        return true;
      };
      while (r1 + 1 < nr && open(r1 + 1)) r1++;
      const cell = { r, c, rs: r1 - r + 1, cs: c1 - c + 1, x0: xs[c], y0: ys[r], x1: xs[c1 + 1], y1: ys[r1 + 1], segs: [] };
      for (let i = r; i <= r1; i++) for (let j = c; j <= c1; j++) own[i][j] = cell;
    }
  }
  const cells = [...new Set(own.flat())].sort((a, b) => a.r - b.r || a.c - b.c);
  const box = { x0: xs[0], y0: ys[0], x1: xs[nc], y1: ys[nr] };
  const area = (box.x1 - box.x0) * (box.y1 - box.y0);
  const inner = segs.filter((s) => {
    const shared = overlap(s.x0, s.x1, box.x0, box.x1);
    return shared > (s.x1 - s.x0) * 0.4 && shared > 0 && inside(box.x0, (s.y0 + s.y1) / 2, box);
  });
  if (!inner.length) return null;
  // Satu kotak besar adalah bingkai halaman; satu kotak kecil dengan teks adalah kotak catatan.
  if (cells.length === 1 && (area > page.width * page.height * 0.35 || box.x1 - box.x0 < 30)) return null;

  const at = (x, y) => {
    let c = 0;
    while (c < nc - 1 && x > xs[c + 1]) c++;
    let r = 0;
    while (r < nr - 1 && y > ys[r + 1]) r++;
    return own[r][c];
  };
  const filledCells = new Map();
  for (const s of inner) {
    const y = s.base - s.size * 0.3;
    const { chars } = s;
    const place = chars.map((ch) => at((ch.x0 + ch.x1) / 2, y));
    // Angka atau kata yang meluber melewati garis tetap utuh di sel yang memuat sebagian besarnya: "1.250.000.000", bukan
    // "1.2" dan "50.000.000". Huruf yang menempel itu satu kata, kecuali bila garisnya tepat di antara keduanya.
    const joined = (i) => {
      const [a, b] = [chars[i - 1], chars[i]];
      if (a.c === ' ' || b.c === ' ' || a.img || b.img || Math.abs(b.x0 - a.x1) > s.size * 0.02) return false;
      return place[i] === place[i - 1] || Math.abs(a.x1 - place[i - 1].x1) > 0.05;
    };
    for (let from = 0, i = 1; i <= chars.length; i++) {
      if (i < chars.length && joined(i)) continue;
      const word = place.slice(from, i);
      const share = (c) => word.filter((w) => w === c).length;
      if (word.some((c) => c !== word[0])) place.fill(word.reduce((a, b) => (share(b) > share(a) ? b : a)), from, i);
      from = i;
    }
    let part = [];
    let cell = null;
    const flush = () => {
      const t = trimChars(part);
      if (t.length) filledCells.set(cell, [...(filledCells.get(cell) || []), makeSeg(t)]);
      part = [];
    };
    chars.forEach((ch, i) => {
      const target = ch.c === ' ' ? cell || at(ch.x0, y) : place[i];
      if (cell && target !== cell) flush();
      cell = target;
      part.push(ch);
    });
    flush();
  }
  if (cells.length >= 6 && filledCells.size / cells.length < 0.1) return null;
  for (const [cell, list] of filledCells) cell.segs = list;

  const edge = (list, pos, a, b) => {
    const r = list.find((q) => Math.abs(q.pos - pos) <= 2.6 && overlap(q.a, q.b, a, b) > (b - a) * 0.5);
    return r && !r.soft ? { w: r.w, color: r.color } : null;
  };
  for (const c of cells) {
    c.border = {
      top: edge(H, c.y0, c.x0, c.x1),
      bottom: edge(H, c.y1, c.x0, c.x1),
      left: edge(V, c.x0, c.y0, c.y1),
      right: edge(V, c.x1, c.y0, c.y1),
    };
  }
  return { type: 'table', ruled: true, ...box, xs, ys, cells, used: new Set(inner) };
}

// ============================================================================
// 4. TABEL TANPA GARIS
// ============================================================================
/** Baris visual: potongan pada garis dasar yang sama. */
function rowsOf(segs) {
  const rows = [];
  for (const s of [...segs].sort((a, b) => a.base - b.base || a.x0 - b.x0)) {
    const row = rows[rows.length - 1];
    if (row && Math.abs(row.base - s.base) <= Math.max(2, Math.min(row.size, s.size) * 0.35)) row.segs.push(s);
    else rows.push({ base: s.base, size: s.size, segs: [s] });
  }
  for (const r of rows) {
    r.segs.sort((a, b) => a.x0 - b.x0);
    const main = r.segs.reduce((m, s) => (s.chars.length > m.chars.length ? s : m));
    Object.assign(r, hullOf(r.segs), { size: main.size, base: main.base });
  }
  return rows;
}

const BULLET = /^[•●○◦▪▫■□‣⁃∙·➢➤►❖✓✔☑☐★→–—*-]$/;
const NUMBER = /^(\(?)(\d{1,3}|[a-z]|[A-Z]|[ivxl]{1,6}|[IVXL]{1,6})([.)])$/;
const MULTILEVEL = /^\d{1,2}(\.\d{1,2}){1,4}\.?$/;
/** "1.2 Latar Belakang" bernomor, "12.5 kg" dan "12.0 - 16.0" tidak: sesudah nomor bertingkat harus ada judul, bukan satuan atau angka lain. */
const UNIT_ONLY = /^(?:\p{L}{1,3}\d?[²³]?(?:\/\p{L}+)?|gram|liter|meter|persen|orang|hari|menit|bulan|tahun|buah|unit|lembar|juta|jutaan|ribu|miliar|watt)\.?$/iu;
const isTitle = (text) => /^[^\p{L}\p{N}]*\p{L}/u.test(text) && !UNIT_ONLY.test(text.trim());
const leftOf = (s) => (s.marker ? s.marker.x0 : s.x0);

/** Blok tanda tangan di bawah teks dua kolom (baris kiri dan kanan sejajar, terpisah jarak besar) bukan lanjutan kolomnya. */
function trimFooter(run, x) {
  const list = run.filter((i) => i.chars);
  if (list.length < run.length) return run;
  const rows = rowsOf(list);
  for (let i = rows.length - 1; i > 2 && rows.length - i <= 5; i--) {
    const pair = rows[i].segs;
    if (pair.length !== 2 || pair[0].x1 > x || pair[1].x0 < x || pair.some((s) => s.chars.length > 40)) return run;
    if (rows[i].base - rows[i - 1].base > 2.2 * Math.max(rows[i].size, rows[i - 1].size) && rows[i - 1].segs.some((s) => s.chars.length > 24)) return rows.slice(0, i).flatMap((r) => r.segs);
  }
  return run;
}

/** Isi kolom kiri yang seluruhnya di atas awal kolom kanan dan terpisah jarak dari sisanya berada di luar pita kolom. */
function trimHeader(run, x) {
  const right = run.filter((i) => i.x1 > x);
  if (!right.length) return run;
  const top = Math.min(...right.map((i) => i.y0));
  const left = run.filter((i) => i.x1 <= x).sort((a, b) => a.y0 - b.y0);
  let cut = 0;
  let floor = -Infinity;
  for (let n = 0; n < left.length; n++) {
    if (n && floor <= top && left[n].y0 - floor > (left[n].size || 12) * 0.6) cut = n;
    floor = Math.max(floor, left[n].y1);
  }
  const gone = new Set(left.slice(0, cut));
  return run.filter((i) => !gone.has(i));
}

/** Penanda daftar di awal baris dipisahkan dari teksnya, supaya tidak dikira kolom tabel. */
function attachMarkers(segs) {
  const out = [];
  for (const row of rowsOf(segs)) {
    for (let i = 0; i < row.segs.length; i++) {
      const s = row.segs[i];
      const next = row.segs[i + 1];
      const text = textOf(s.chars).trim();
      const bullet = BULLET.test(text) || text === 'o';
      const numbered = (NUMBER.test(text) || MULTILEVEL.test(text)) && row.segs.length === 2;
      if (next && (bullet || numbered) && next.x0 - s.x1 < 50) {
        out.push({ ...next, marker: { text, x0: s.x0, style: s.chars[0].s } });
        i++;
        continue;
      }
      // "1. Teks" dan "• Teks" dalam satu potongan
      const space = s.chars.findIndex((c) => c.c === ' ');
      const head = space > 0 ? textOf(s.chars.slice(0, space)) : '';
      if (head && (BULLET.test(head) || NUMBER.test(head) || (MULTILEVEL.test(head) && isTitle(textOf(s.chars.slice(space)))))) {
        out.push({ ...makeSeg(trimChars(s.chars.slice(space))), marker: { text: head, x0: s.x0, style: s.chars[0].s } });
      } else out.push(s);
    }
  }
  return out;
}

const NUMERICISH = /^[(+-]?\s*(rp\.?|idr|usd|\$|€)?\s*[\d.,]+\s*(%|,-)?\)?$/i;

/** Kolom dari sekumpulan baris: potongan yang tumpang tindih secara mendatar ada di kolom yang sama. */
function columnsOf(rows) {
  const cols = [];
  const spanners = [];
  const all = rows.flatMap((r) => r.segs).sort((a, b) => a.x1 - leftOf(a) - (b.x1 - leftOf(b)));
  for (const s of all) {
    const x0 = leftOf(s);
    const hit = cols.filter((c) => overlap(c.x0, c.x1, x0, s.x1) > Math.min(1.5, (s.x1 - x0) * 0.2));
    if (hit.length > 1) spanners.push(s);
    else if (hit.length) {
      hit[0].x0 = Math.min(hit[0].x0, x0);
      hit[0].x1 = Math.max(hit[0].x1, s.x1);
      hit[0].segs.push(s);
    } else cols.push({ x0, x1: s.x1, segs: [s] });
  }
  cols.sort((a, b) => a.x0 - b.x0);
  return { cols, spanners };
}

function looksAligned(col) {
  const near = (list) => {
    const m = median(list);
    return list.filter((v) => Math.abs(v - m) <= 2.5).length / list.length;
  };
  return Math.max(near(col.segs.map(leftOf)), near(col.segs.map((s) => s.x1)), near(col.segs.map((s) => (s.x0 + s.x1) / 2))) >= 0.6;
}

function findOpenTables(segs, eager) {
  const rows = rowsOf(segs);
  const tables = [];
  let i = 0;
  while (i < rows.length) {
    if (rows[i].segs.length < 2) {
      i++;
      continue;
    }
    let j = i;
    let lastMulti = i;
    const { size } = rows[i];
    while (j + 1 < rows.length) {
      const next = rows[j + 1];
      const gap = next.base - rows[j].base;
      if (gap > Math.max(size, next.size) * 3.2 || next.size > size * 1.6 || next.size < size * 0.6) break;
      if (next.segs.length > 1) lastMulti = j + 1;
      else if (j + 1 - lastMulti > 2) break;
      j++;
    }
    let found = null;
    for (let end = lastMulti, tries = 0; end > i && !found && tries < 40; end--) {
      if (rows[end].segs.length < 2) continue;
      tries++;
      found = openTable(rows.slice(i, end + 1), eager);
    }
    if (found) tables.push(found);
    i += found ? found.rowCount : 1;
  }
  return tables;
}

function openTable(rows, eager) {
  const multi = rows.filter((r) => r.segs.length > 1);
  if (multi.length < 2 || multi.length / rows.length < 0.5) return null;
  const { cols, spanners } = columnsOf(rows);
  const segs = rows.flatMap((r) => r.segs);
  if (cols.length < 2 || cols.length > 80 || spanners.length > segs.length * 0.25) return null;
  const end = cols[cols.length - 1];
  // Baris tunggal yang melintasi hampir semua kolom adalah kalimat biasa, bukan isi tabel.
  const wide = new Set(spanners.filter((s) => s.x1 - s.x0 > (end.x1 - cols[0].x0) * 0.6));
  if (rows.some((r) => r.segs.length === 1 && wide.has(r.segs[0]))) return null;
  for (let c = 1; c < cols.length; c++) if (cols[c].x0 - cols[c - 1].x1 < 2) return null;
  const letters = cols.map((c) => median(c.segs.map((s) => s.chars.length)));
  const numeric = cols.some((c) => c.segs.filter((s) => NUMERICISH.test(textOf(s.chars).trim())).length >= Math.max(1, c.segs.length * 0.4));
  // Kolom koran: semua kolom berisi kalimat panjang.
  if (letters.filter((n) => n >= 24).length >= 2 && !numeric) return null;
  if (!numeric && !eager) {
    if (cols.some((c) => c.segs.length > 1 && !looksAligned(c))) return null;
    if (cols.length === 2 && multi.length < 3) return null;
  }

  // Potongan lanjutan tanpa kolom pertama yang menempel ke baris atasnya adalah teks sel yang terbungkus.
  const gaps = rows.slice(1).map((r, i) => r.base - rows[i].base);
  const normal = median(gaps);
  const lines = [];
  rows.forEach((r, i) => {
    const isTail = i > 0 && leftOf(r.segs[0]) > cols[0].x1 && gaps[i - 1] < normal * 0.82 && gaps[i - 1] < r.size * 1.5;
    if (isTail) lines[lines.length - 1].push(r);
    else lines.push([r]);
  });
  const boxes = lines.map((g) => hullOf(g));
  const whole = hullOf(rows);
  const ys = [whole.y0 - 1];
  for (let i = 1; i < boxes.length; i++) ys.push(Math.max((boxes[i - 1].y1 + boxes[i].y0) / 2, ys[i - 1] + 1));
  ys.push(Math.max(whole.y1 + 1, ys[ys.length - 1] + 1));
  const xs = [cols[0].x0 - 3];
  for (let c = 1; c < cols.length; c++) xs.push(clamp(cols[c].x0 - 4, (cols[c - 1].x1 + cols[c].x0) / 2, cols[c].x0 - 1));
  xs.push(end.x1 + Math.max(4, (end.x1 - end.x0) * 0.08));

  const cells = [];
  lines.forEach((group, r) => {
    const taken = Array(cols.length).fill(null);
    for (const s of group.flatMap((g) => g.segs)) {
      const x0 = leftOf(s);
      let hit = cols.map((c, i) => (overlap(c.x0, c.x1, x0, s.x1) > 1 ? i : -1)).filter((v) => v >= 0);
      if (!hit.length) hit = [cols.reduce((best, c, i) => (Math.abs(c.x0 - x0) < Math.abs(cols[best].x0 - x0) ? i : best), 0)];
      let cell = taken.slice(hit[0], hit[hit.length - 1] + 1).find(Boolean);
      if (!cell) {
        cell = { r, c: hit[0], rs: 1, cs: 1, segs: [] };
        cells.push(cell);
      }
      const from = Math.min(cell.c, hit[0]);
      const to = Math.max(cell.c + cell.cs - 1, hit[hit.length - 1]);
      for (let c = from; c <= to; c++) {
        const other = taken[c];
        if (other && other !== cell) {
          cell.segs.push(...other.segs);
          cells.splice(cells.indexOf(other), 1);
          for (let i = 0; i < taken.length; i++) if (taken[i] === other) taken[i] = cell;
        }
        taken[c] = cell;
      }
      cell.segs.push(s);
    }
    taken.forEach((cell, c) => {
      if (!cell) {
        cells.push({ r, c, rs: 1, cs: 1, segs: [] });
        return;
      }
      cell.c = taken.indexOf(cell);
      cell.cs = taken.lastIndexOf(cell) - cell.c + 1;
    });
  });
  for (const c of cells) Object.assign(c, { x0: xs[c.c], x1: xs[c.c + c.cs], y0: ys[c.r], y1: ys[c.r + c.rs], border: {} });
  cells.sort((a, b) => a.r - b.r || a.c - b.c);
  return { type: 'table', ruled: false, x0: xs[0], x1: xs[xs.length - 1], y0: ys[0], y1: ys[ys.length - 1], xs, ys, cells, used: new Set(segs), rowCount: rows.length };
}

// ============================================================================
// 5. URUTAN BACA, PARAGRAF, DAN DOKUMEN
// ============================================================================
/**
 * Pecah sekumpulan benda (potongan teks, tabel, gambar) menjadi pita dari atas ke bawah. Pita 'cols' berisi kolom
 * koran yang dibaca satu per satu dari kiri; selain itu pita 'flow'.
 */
function bandsOf(items, depth = 0) {
  if (!items.length) return [];
  if (items.length < 4 || depth > 6) return [{ type: 'flow', items }];
  // Garis lepas bukan isi kolom: deretan garis isian di kanan label tidak boleh memecah halaman menjadi dua kolom.
  const tall = (list) => list.reduce((n, i) => n + (i.type === 'hr' ? 0 : i.chars ? 1 : Math.max(1, Math.round((i.y1 - i.y0) / 14))), 0);
  const grid = (x) => Math.round(x / 4) * 4;
  const centers = new Map();
  const vote = (x, n) => centers.set(grid(x), (centers.get(grid(x)) || 0) + n);
  for (const row of rowsOf(items.filter((i) => i.chars))) {
    for (let i = 1; i < row.segs.length; i++) if (leftOf(row.segs[i]) - row.segs[i - 1].x1 > 7) vote(leftOf(row.segs[i]) - 3, 1);
  }
  for (const i of items) if (!i.chars && i.type !== 'hr') [i.x0 - 4, i.x1 + 4].forEach((x) => vote(x, 1));
  const sorted = [...items].sort((a, b) => a.y0 - b.y0);
  let best = null;
  for (const [x] of [...centers].sort((a, b) => b[1] - a[1]).slice(0, 24)) {
    let run = [];
    const test = () => {
      run = trimHeader(trimFooter(run, x), x);
      const L = run.filter((i) => i.x1 <= x);
      const R = run.filter((i) => i.x1 > x);
      run = [];
      // Gambar yang berjajar tanpa teks bukan kolom; cukup satu baris gambar.
      if (tall(L) < 3 || tall(R) < 3 || [...L, ...R].filter((i) => i.chars).length < 3) return;
      const [a, b] = [hullOf(L), hullOf(R)];
      const shared = overlap(a.y0, a.y1, b.y0, b.y1);
      if (Math.min(...R.map(leftOf)) - a.x1 < 8 || shared < Math.min(a.y1 - a.y0, b.y1 - b.y0) * 0.5) return;
      const score = shared * Math.min(tall(L), tall(R));
      if (!best || score > best.score) best = { score, L, R };
    };
    for (const it of sorted) {
      if (it.x1 <= x || leftOf(it) >= x) run.push(it);
      else test();
    }
    test();
  }
  if (!best) return [{ type: 'flow', items }];
  const picked = new Set([...best.L, ...best.R]);
  const box = hullOf([...picked]);
  const rest = items.filter((i) => !picked.has(i));
  const above = rest.filter((i) => (i.y0 + i.y1) / 2 < (box.y0 + box.y1) / 2);
  const below = rest.filter((i) => !above.includes(i));
  const side = (list) => {
    const bands = bandsOf(list, depth + 1);
    // Kolom yang seluruhnya terdiri dari kolom lagi: tiga kolom atau lebih sejajar.
    if (bands.length === 1 && bands[0].type === 'cols') return bands[0].cols;
    return [{ ...hullOf(list), x0: Math.min(...list.map(leftOf)), bands }];
  };
  return [...bandsOf(above, depth + 1), { type: 'cols', ...box, cols: [...side(best.L), ...side(best.R)] }, ...bandsOf(below, depth + 1)];
}

const CJK = /[぀-ヿ㐀-鿿가-힯]/;
const runOf = (text, s) => ({ text, s, u: false, st: false, mark: '', link: '', script: '' });

/** Huruf → potongan bergaya sama (run). */
function toRuns(chars, size, base) {
  const runs = [];
  for (const c of chars) {
    if (c.blank) {
      runs.push({ ...runOf('_'.repeat(Math.max(3, Math.floor((c.x1 - c.x0) / (c.s.size * 0.56)))), c.s), link: c.link || '' });
      continue;
    }
    if (c.img) {
      runs.push({ image: c.img, text: '', link: c.link || '' });
      continue;
    }
    const small = c.s.size < size * 0.82 && c.c !== ' ';
    const script = !small ? '' : c.base < base - size * 0.12 ? 'sup' : c.base > base + size * 0.06 ? 'sub' : '';
    const prev = runs[runs.length - 1];
    const same =
      prev &&
      !prev.image &&
      prev.link === (c.link || '') &&
      (c.c === ' '
        ? prev.u === Boolean(c.u) || !c.u
        : prev.s.key === c.s.key && prev.u === Boolean(c.u) && prev.st === Boolean(c.st) && prev.mark === (c.mark || '') && prev.script === script);
    if (same) prev.text += c.c;
    else runs.push({ text: c.c, s: c.s, u: Boolean(c.u), st: Boolean(c.st), mark: c.mark || '', link: c.link || '', script });
  }
  return runs;
}

const sameStyle = (a, b) => a.s.key === b.s.key && a.u === b.u && a.st === b.st && a.mark === b.mark && a.script === b.script && a.link === b.link;
function appendRuns(list, more) {
  for (const r of more) {
    const prev = list[list.length - 1];
    if (prev && !prev.image && !r.image && !prev.tab && !r.tab && sameStyle(prev, r)) prev.text += r.text;
    else list.push({ ...r });
  }
}

const plainText = (runs) => runs.map((r) => r.text).join('');

/** Baris-baris satu kolom → paragraf. `region` = batas kiri/kanan kolom (atau sel). */
function paragraphsOf(segs, region) {
  const rows = rowsOf(segs);
  if (!rows.length) return [];
  const edge = Math.max(...rows.map((r) => r.x1));
  for (const r of rows) {
    // Teks rata kiri-kanan di kolom sempit punya spasi lebar; itu bukan tab.
    const merged = [];
    for (const s of r.segs) {
      const prev = merged[merged.length - 1];
      if (prev && !s.marker && s.x0 - prev.x1 < r.size * 1.6 && rows.length > 2 && r.x1 > edge - 2) {
        const last = prev.chars[prev.chars.length - 1];
        merged[merged.length - 1] = { ...makeSeg([...prev.chars, spaceAfter(last, s.chars[0]), ...s.chars]), marker: prev.marker };
      } else merged.push(s);
    }
    r.segs = merged;
    r.marker = merged[0].marker || null;
    r.left = leftOf(merged[0]);
    const ink = merged.flatMap((s) => s.chars).filter((c) => c.c !== ' ' && !c.img);
    r.bold = ink.length > 0 && ink.every((c) => c.s.bold);
    r.color = ink.length && ink.every((c) => c.s.color === ink[0].s.color) ? ink[0].s.color : '';
    const word = merged[0].chars.findIndex((c) => c.c === ' ');
    r.wordWidth = merged[0].chars[(word < 0 ? merged[0].chars.length : word) - 1].x1 - merged[0].x0;
  }
  const center = (region.x0 + region.x1) / 2;
  const gaps = new Map();
  for (let i = 1; i < rows.length; i++) {
    if (Math.abs(rows[i].size - rows[i - 1].size) > 0.6) continue;
    const g = Math.round((rows[i].base - rows[i - 1].base) * 2) / 2;
    if (g < rows[i].size * 2.6) gaps.set(g, (gaps.get(g) || 0) + 1);
  }
  const usual = [...gaps].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0]?.[0] || 0;
  const isCentered = (r) => Math.abs((r.left + r.x1) / 2 - center) < 2.5 && r.left - region.x0 > 8;

  const paras = [];
  let p = null;
  for (const r of rows) {
    const prev = p?.rows[p.rows.length - 1];
    let fresh = !p;
    if (p) {
      const gap = r.base - prev.base;
      const limit = p.rows.length > 1 ? p.lead * 1.15 + 0.6 : Math.max(r.size * 1.45, usual * 1.12);
      fresh =
        Boolean(r.marker) ||
        r.segs.length > 1 ||
        prev.segs.length > 1 ||
        gap > limit ||
        Math.abs(r.size - prev.size) > 0.6 ||
        r.bold !== prev.bold ||
        Boolean(r.color && prev.color && r.color !== prev.color) ||
        edge - prev.x1 > r.wordWidth + r.size * 0.5;
      if (!fresh && !(isCentered(r) && isCentered(prev))) {
        const dx = r.left - prev.left;
        if (p.marker && p.rows.length === 1) fresh = Math.abs(r.left - p.rows[0].segs[0].x0) > 6 && Math.abs(dx) > 6;
        else if (p.rows.length === 1) fresh = dx > 4 ? /[.!?:;]$/.test(textOf(prev.segs[0].chars)) || dx > 80 : dx < -80;
        else fresh = Math.abs(dx) > 3.5 && Math.abs(r.x1 - prev.x1) > 2.5;
      }
      if (!fresh) p.lead = p.rows.length === 1 ? gap : (p.lead * (p.rows.length - 1) + gap) / p.rows.length;
    }
    if (fresh) {
      p = { rows: [r], marker: r.marker, lead: 0 };
      paras.push(p);
    } else p.rows.push(r);
  }
  return paras.map((q) => finishParagraph(q, region, edge, usual));
}

function finishParagraph(q, region, edge, usual) {
  const { rows } = q;
  const first = rows[0];
  const last = rows[rows.length - 1];
  const box = hullOf(rows);
  const size = median(rows.map((r) => r.size));
  const runs = [];
  const tabs = [];
  rows.forEach((r, i) => {
    r.segs.forEach((s, j) => {
      if (j > 0) {
        // Teks yang menempel ke tepi kanan (nomor halaman, tanggal) tetap rata kanan setelah diedit.
        const toRight = j === r.segs.length - 1 && region.x1 - s.x1 < 4 && s.x0 - r.segs[j - 1].x1 > size * 3;
        tabs.push(toRight ? { x: s.x1, align: 'right' } : { x: s.x0, align: 'left' });
        runs.push({ tab: true, text: '\t' });
      } else if (i > 0 && runs.length) {
        const tail = runs[runs.length - 1];
        if (!tail.image) {
          if (/­$/.test(tail.text)) tail.text = tail.text.slice(0, -1);
          else if (!/\p{L}-$/u.test(tail.text) && !(CJK.test(tail.text.slice(-1)) && CJK.test(s.chars[0].c))) tail.text += ' ';
        }
      }
      appendRuns(runs, toRuns(s.chars, s.size, s.base));
    });
  });
  const near = (list, tol = 1.6) => Math.max(...list) - Math.min(...list) <= tol;
  const lefts = rows.map((r) => r.left);
  const center = (region.x0 + region.x1) / 2;
  const x0 = Math.min(box.x0, first.left);
  let align = 'left';
  if (!q.marker && !tabs.length) {
    const mid = rows.every((r) => Math.abs((r.left + r.x1) / 2 - center) < 3);
    if (mid && x0 - region.x0 > 6 && (rows.length === 1 || !near(lefts))) align = 'center';
    else if (rows.length > 1 && near(rows.map((r) => r.x1)) && !near(lefts.slice(1), 3)) align = 'right';
    else if (rows.length === 1 && region.x1 - box.x1 < 3 && x0 - region.x0 > Math.max(20, (region.x1 - region.x0) * 0.3)) align = 'right';
  }
  if (align === 'left' && !tabs.length && near(rows.slice(0, -1).map((r) => r.x1), 2)) {
    if (rows.length > 2 || (rows.length === 2 && Math.abs(rows[0].x1 - region.x1) < 1.5 && Math.abs(rows[0].x1 - edge) < 1)) align = 'justify';
  }
  const textLeft = first.segs[0].x0;
  let left = rows.length > 1 ? Math.min(...lefts.slice(1)) : first.left;
  if (q.marker && (rows.length === 1 || Math.abs(left - textLeft) < 6)) left = textLeft;
  return {
    type: 'p',
    ...box,
    x0,
    runs,
    tabs,
    align,
    size,
    bold: rows.every((r) => r.bold),
    nLines: rows.length,
    lead: rows.length > 1 ? (last.base - first.base) / (rows.length - 1) : clamp(usual || size * 1.2, size * 1.05, size * 1.3),
    base0: first.base,
    base1: last.base,
    left,
    first: first.left,
    marker: q.marker,
    region,
  };
}

const ROMAN = [[50, 'l'], [40, 'xl'], [10, 'x'], [9, 'ix'], [5, 'v'], [4, 'iv'], [1, 'i']];
function toRoman(n) {
  let out = '';
  for (const [value, text] of ROMAN) for (; n >= value; n -= value) out += text;
  return out;
}
function romanValue(text) {
  for (let i = 1; i <= 89; i++) if (toRoman(i) === text) return i;
  return 0;
}

/** Penanda "a)" / "(2)" / "iv." → jenis dan nilainya. Huruf i/v/x dianggap abjad bila melanjutkan daftar abjad. */
function readMarker(text, prev) {
  if (BULLET.test(text) || text === 'o') return { kind: 'bullet', text };
  const m = NUMBER.exec(text);
  if (!m) return null;
  const pattern = `${m[1]}%${m[3]}`;
  const body = m[2];
  if (/^\d+$/.test(body)) return body[0] === '0' ? null : { kind: 'decimal', pattern, value: Number(body) };
  const low = body.toLowerCase();
  const upper = body !== low;
  const alpha = low.length === 1 ? low.charCodeAt(0) - 96 : 0;
  const roman = romanValue(low);
  const alphaKind = upper ? 'upperLetter' : 'lowerLetter';
  const follows = prev?.kind === alphaKind && prev.pattern === pattern && prev.value === alpha - 1;
  if (alpha && (!roman || follows)) return { kind: alphaKind, pattern, value: alpha };
  return roman ? { kind: upper ? 'upperRoman' : 'lowerRoman', pattern, value: roman } : null;
}

/** Jalankan fn untuk setiap paragraf, termasuk isi sel dan kolom. */
function eachParagraph(blocks, fn, inCell = false) {
  for (const b of blocks) {
    if (b.type === 'p') fn(b, inCell);
    else if (b.type === 'table') b.cells.forEach((c) => eachParagraph(c.blocks, fn, true));
    else if (b.type === 'cols') b.cols.forEach((c) => eachParagraph(c.blocks, fn, inCell));
  }
}

/** Tingkat judul dan nomor daftar ditentukan dari seluruh dokumen, bukan per halaman. */
function classify(pages) {
  const weight = new Map();
  for (const pg of pages) eachParagraph(pg.blocks, (p) => weight.set(p.size, (weight.get(p.size) || 0) + plainText(p.runs).length));
  const body = [...weight].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0]?.[0] || 11;
  const isHead = (p) => {
    const text = plainText(p.runs);
    return p.size >= body * 1.14 && p.nLines <= 3 && !p.tabs.length && text.length <= 200 && /\p{L}/u.test(text);
  };
  const sizes = new Set();
  for (const pg of pages) eachParagraph(pg.blocks, (p, inCell) => { if (!inCell && isHead(p)) sizes.add(Math.round(p.size)); });
  const order = [...sizes].sort((a, b) => b - a);
  const stats = { paragraphs: 0, headings: 0, listItems: 0 };
  let seq = 0;
  let open = [];
  for (const pg of pages) {
    eachParagraph(pg.blocks, (p, inCell) => {
      stats.paragraphs++;
      const text = `${p.marker ? `${p.marker.text} ` : ''}${plainText(p.runs)}`.trim();
      if (!inCell && isHead(p)) p.heading = Math.min(6, order.indexOf(Math.round(p.size)) + 1);
      else if (!inCell && p.bold && p.nLines === 1 && !p.tabs.length && /^(bab|pasal|bagian|chapter)\s+([ivxl]+|\d+)\b/i.test(text)) p.heading = Math.min(6, order.length + 1);
      if (p.heading) stats.headings++;
      if (!p.marker) return;
      const near = open.find((l) => Math.abs(l.x - p.marker.x0) < 4);
      const m = p.heading ? null : readMarker(p.marker.text, near?.last);
      if (!m) {
        // Nomor bertingkat dan nomor judul ditulis sebagai teks biasa agar persis seperti aslinya.
        const tight = p.heading || p.left - p.marker.x0 < 1;
        p.runs.unshift(runOf(p.marker.text + (tight ? ' ' : ''), p.marker.style), ...(tight ? [] : [{ tab: true, text: '\t' }]));
        if (!tight) p.tabs.unshift({ x: p.left, align: 'left' });
        else p.left = p.first;
        p.marker = null;
        return;
      }
      stats.listItems++;
      open = open.filter((l) => l.x <= p.marker.x0 + 4);
      const follows = (l) => Math.abs(l.x - p.marker.x0) < 4 && l.last.kind === m.kind && l.last.pattern === m.pattern && l.last.text === m.text && (m.kind === 'bullet' || l.last.value === m.value - 1);
      let list = open.find(follows);
      if (!list) {
        open = open.filter((l) => Math.abs(l.x - p.marker.x0) >= 4);
        list = { id: ++seq, x: p.marker.x0, start: m.value || 1 };
        open.push(list);
      }
      list.last = m;
      p.list = { ...m, id: list.id, start: list.start, level: Math.min(8, open.indexOf(list)) };
    });
  }
  return { body, stats };
}

const SAFE_LINK = /^(https?|mailto|tel|ftp):/i;

/** Tautan halaman → tanda di setiap huruf yang ada di dalam kotaknya. */
function markLinks(pdfDoc, page, segs, origin, k, issues) {
  const boxes = [];
  for (const link of page.getLinks()) {
    try {
      const b = link.getBounds();
      const uri = link.getURI() || '';
      let target = '';
      if (SAFE_LINK.test(uri)) target = cleanText(uri);
      else if (!link.isExternal()) {
        const to = pdfDoc.resolveLink(link);
        if (to >= 0) target = `#hal-${to + 1}`;
      }
      if (target) boxes.push({ target, x0: (b[0] - origin[0]) * k, y0: (b[1] - origin[1]) * k, x1: (b[2] - origin[0]) * k, y1: (b[3] - origin[1]) * k });
      else issues.badLinks++;
    } catch {
      issues.badLinks++;
    }
  }
  if (!boxes.length) return boxes;
  for (const s of segs) {
    const near = boxes.filter((b) => overlap(b.x0, b.x1, s.x0, s.x1) > 0 && overlap(b.y0, b.y1, s.y0, s.y1) > 0);
    if (!near.length) continue;
    for (const c of s.chars) {
      const hit = near.find((b) => inside((c.x0 + c.x1) / 2, c.base - c.s.size * 0.25, b, 0.5));
      if (hit) c.link = hit.target;
    }
  }
  return boxes;
}

/** Garis tipis di bawah/tengah huruf adalah garis bawah/coretan, bukan garis tabel. */
function markLines(rules, segs) {
  return rules.filter((r) => {
    if (r.o !== 'h') return true;
    for (const s of segs) {
      if (r.w > Math.max(1.6, s.size * 0.13) || r.a < s.x0 - s.size * 0.4 || r.b > s.x1 + s.size * 0.4) continue;
      const dy = (r.pos - s.base) / s.size;
      const kind = dy > -0.02 && dy < 0.3 ? 'u' : dy < -0.14 && dy > -0.45 ? 'st' : '';
      if (!kind) continue;
      let hit = 0;
      for (const c of s.chars) {
        const x = (c.x0 + c.x1) / 2;
        if (x >= r.a - 0.5 && x <= r.b + 0.5) {
          c[kind] = true;
          hit++;
        }
      }
      if (hit) return false;
    }
    return true;
  });
}

const gridBox = (rules) => hullOf(rules.map((r) => (r.o === 'h' ? { x0: r.a, x1: r.b, y0: r.pos, y1: r.pos } : { x0: r.pos, x1: r.pos, y0: r.a, y1: r.b })));

/** Titik atau kotak kecil di depan teks adalah butir daftar yang digambar (gaya browser), bukan gambar. */
function drawnBullets(art, segs) {
  const bullets = [];
  const rest = art.filter((a) => {
    const [w, h] = [a.x1 - a.x0, a.y1 - a.y0];
    if (a.shade || w < 1.5 || w > 8 || Math.abs(w - h) > Math.max(1.2, w * 0.4)) return true;
    const s = segs.find((q) => q.x0 - a.x1 > 1 && q.x0 - a.x1 < 30 && w < q.size * (a.stroke ? 0.45 : 0.65) && (a.y0 + a.y1) / 2 > q.base - q.size * 0.75 && (a.y0 + a.y1) / 2 < q.base);
    if (!s || segs.some((q) => q !== s && q.x1 <= a.x0 + 1 && a.x0 - q.x1 < 20 && Math.abs(q.base - s.base) < 2)) return true;
    const c = { c: a.square ? '\u25aa' : a.stroke ? '\u25e6' : '\u2022', x0: a.x0, x1: a.x1, y0: s.y0, y1: s.y1, ox: a.x0, base: s.base, s: { ...s.chars[0].s, bold: false, ...(a.color && { color: a.color }), key: `${s.chars[0].s.key}|butir${a.color || ''}` } };
    bullets.push({ ...hullOf([c]), chars: [c], size: s.size, base: s.base });
    return false;
  });
  return { bullets, rest };
}

/** Hasil pindai sering disimpan sebagai pita-pita yang bersambung; satukan kembali menjadi satu gambar. */
function joinStrips(images) {
  const out = [];
  for (const img of images) {
    const host = out.find((o) => {
      const w = Math.min(o.x1 - o.x0, img.x1 - img.x0);
      const h = Math.min(o.y1 - o.y0, img.y1 - img.y0);
      const ox = overlap(o.x0, o.x1, img.x0, img.x1);
      const oy = overlap(o.y0, o.y1, img.y0, img.y1);
      const sameCols = Math.abs(o.x0 - img.x0) < 1 && Math.abs(o.x1 - img.x1) < 1 && oy > -0.7;
      const sameRows = Math.abs(o.y0 - img.y0) < 1 && Math.abs(o.y1 - img.y1) < 1 && ox > -0.7;
      return sameCols || sameRows || (ox > w * 0.9 && oy > h * 0.9);
    });
    if (host) Object.assign(host, hullOf([host, img]), { parts: [...host.parts, ...img.parts] });
    else out.push({ ...img });
  }
  return out;
}

/** Bidang dan kurva yang berdekatan adalah satu gambar vektor (grafik, logo). */
function clusterArt(items) {
  let clusters = [];
  for (const it of items) {
    let box = { x0: it.x0, y0: it.y0, x1: it.x1, y1: it.y1, zs: it.zs || [it.z], n: it.n || 1 };
    const rest = [];
    for (const c of clusters) {
      if (overlap(c.x0, c.x1, box.x0, box.x1) > -5 && overlap(c.y0, c.y1, box.y0, box.y1) > -5) box = { ...hullOf([c, box]), zs: c.zs.concat(box.zs), n: c.n + box.n };
      else rest.push(c);
    }
    clusters = [...rest, box];
  }
  return clusters;
}

const mid = (b) => [(b.x0 + b.x1) / 2, (b.y0 + b.y1) / 2];

/** Baris hasil OCR disamakan bentuknya dengan baris dari PDF supaya analisis berikutnya sama. */
function ocrLines(mupdf, result, width, height) {
  const out = [];
  const font = new mupdf.Font('Helvetica');
  const measure = (text) => [...text].reduce((n, c) => n + font.advanceGlyph(font.encodeCharacter(c.codePointAt(0))), 0);
  const lines = (result?.lines || []).map((l) => ({ ...l, words: l.words?.length ? l.words : [l] }));
  // Ukuran huruf dihitung dari LEBAR kata: tinggi kotak OCR berubah-ubah menurut huruf yang kebetulan ada di baris itu.
  const sizes = lines.map((l) => {
    const em = l.words.reduce((n, w) => n + measure(cleanText(w.text).trim()), 0);
    const byWidth = (l.words.reduce((n, w) => n + w.wNorm, 0) * width) / Math.max(0.1, em);
    return clamp(byWidth, l.hNorm * height * 0.45, l.hNorm * height * 1.3);
  });
  destroyQuietly(font);
  const usual = median(lines.flatMap((l, i) => Array(Math.ceil(l.text?.length / 10) || 1).fill(sizes[i])));
  for (const [i, l] of lines.entries()) {
    const { words } = l;
    const near = Math.abs(sizes[i] - usual) < usual * 0.09 ? usual : sizes[i];
    const size = Math.max(4, Math.round(near * 2) / 2);
    const s = { key: `Arial|${size}`, font: 'Arial', size, bold: false, italic: false, color: '000000' };
    const chars = [];
    const base = (l.yNorm + l.hNorm * 0.8) * height;
    for (const w of words) {
      const text = [...cleanText(w.text).trim()];
      const x0 = w.xNorm * width;
      const step = (w.wNorm * width) / Math.max(1, text.length);
      text.forEach((c, i) => chars.push({ c: /\s/.test(c) ? ' ' : c, x0: x0 + i * step, x1: x0 + (i + 1) * step, y0: l.yNorm * height, y1: (l.yNorm + l.hNorm) * height, ox: x0 + i * step, base, s }));
      chars.push({ ...(chars[chars.length - 1] || { s }), c: ' ' });
    }
    if (chars.some((c) => c.c !== ' ')) out.push({ dir: [1, 0], wmode: 0, chars });
  }
  return out;
}

// Pindaian yang ditempeli nomor halaman atau keterangan kode QR punya sedikit teks asli, padahal isinya tetap gambar.
// Sampul bergambar terlihat sama; bedanya baru ketahuan dari tulisan di gambarnya.
const STAMP_LETTERS = 300;
const STAMPED_AREA = 0.7;
const SCAN_LETTERS = 20;
const looksStamped = (text, g, area) => text.glyphs < STAMP_LETTERS && !g.hiddenText && g.images.reduce((n, i) => n + (i.x1 - i.x0) * (i.y1 - i.y0), 0) >= area * STAMPED_AREA;

/** Hasil OCR tanpa kata yang di halamannya memang sudah berupa teks. */
function beyondText(result, lines, width, height) {
  const boxes = lines.filter((l) => l.chars.length).map(({ chars }) => ({
    x0: Math.min(...chars.map((c) => c.x0)), y0: Math.min(...chars.map((c) => c.y0)),
    x1: Math.max(...chars.map((c) => c.x1)), y1: Math.max(...chars.map((c) => c.y1)),
  }));
  const isNew = (w) => !boxes.some((b) => inside((w.xNorm + w.wNorm / 2) * width, (w.yNorm + w.hNorm / 2) * height, b, 2));
  const found = (result?.lines || []).map((l) => ({ ...l, words: (l.words?.length ? l.words : [l]).filter(isNew) }));
  return { lines: found.filter((l) => l.words.length) };
}

/**
 * Tahap pertama satu halaman: semua yang butuh dokumen PDF terbuka, termasuk potret gambar.
 * options.noImages: gambar hanya dihitung, tidak dipotret (Excel).
 * options.keepText: teks di dalam grafik tetap teks (PowerPoint dan tata letak presisi).
 */
async function readPage(mupdf, pdfDoc, index, options, issues) {
  const page = pdfDoc.loadPage(index);
  let list = null;
  try {
    const b = page.getBounds();
    const [w, h] = [Math.max(1, b[2] - b[0]), Math.max(1, b[3] - b[1])];
    const k = Math.min(1, (options.maxSide || Infinity) / Math.max(w, h));
    const origin = [b[0], b[1]];
    const pg = { index, number: index + 1, width: w * k, height: h * k, k, origin, segs: [], rotated: [], tables: [], images: [], rules: [], shades: [], decor: null, scanned: false };
    const pageBox = { x0: 0, y0: 0, x1: pg.width, y1: pg.height };
    // Lewat daftar tampilan, bukan page.toStructuredText(): isian formulir dan anotasi teks juga isi dokumen.
    list = core.pageDisplayList(mupdf, page, {});
    const text = readTextLines(list, origin, k);
    const g = readGraphics(mupdf, list, origin, k, pageBox);
    issues.glyphs += text.glyphs;
    issues.unmapped += text.unmapped;
    let { lines } = text;
    let fromOcr = false;
    if (!text.glyphs) {
      const blank = !g.images.length && !g.art.length && !g.fills.length && !g.rules.length;
      if (!blank) {
        pg.scanned = true;
        if (options.ocr) {
          lines = ocrLines(mupdf, await options.ocr(page), pg.width, pg.height);
          fromOcr = lines.length > 0;
          if (fromOcr) issues.ocrPages.push(pg.number);
          else issues.ocrEmpty.push(pg.number);
        }
      }
    } else if (looksStamped(text, g, pg.width * pg.height)) {
      pg.stamped = true;
      const found = options.ocr ? ocrLines(mupdf, beyondText(await options.ocr(page), lines, pg.width, pg.height), pg.width, pg.height) : [];
      if (found.reduce((n, l) => n + l.chars.filter((c) => c.c !== ' ').length, 0) >= SCAN_LETTERS) {
        lines = [...lines, ...found];
        fromOcr = true;
        issues.ocrPages.push(pg.number);
      }
    }
    const built = buildSegs(lines);
    pg.rotated = built.rotated;
    let { segs } = built;
    const linkBoxes = markLinks(pdfDoc, page, [...segs, ...built.rotated], origin, k, issues);
    for (const key of ['art', 'fills']) {
      const found = drawnBullets(g[key].map((a) => (key === 'fills' ? { ...a, square: true } : a)), segs);
      segs.push(...found.bullets);
      g[key] = found.rest;
    }
    let rules = markLines(g.rules, segs);
    const area = pg.width * pg.height;
    const hidden = fromOcr || (g.hiddenText > 0 && g.hiddenText >= g.shownText * 4);

    // --- Gambar ---
    let images = joinStrips(g.images);
    if (hidden) {
      const backs = images.filter((i) => (i.x1 - i.x0) * (i.y1 - i.y0) > area * 0.6);
      if (backs.length) {
        pg.scanText = true;
        issues.scanBacks.push(pg.number);
        if (!options.keepBack) {
          images.filter((i) => backs.includes(i)).forEach((i) => i.parts.forEach((p) => destroyQuietly(p.image)));
          images = images.filter((i) => !backs.includes(i));
        }
      }
    }

    // --- Tabel bergaris ---
    const merged = mergeRules(rules);
    const usedZ = new Set();
    if (!options.noTables) {
      const ruled = findGrids(merged);
      const colored = fillGrids(g.fills.filter((f) => f.color !== 'FFFFFF' && f.alpha > 0.05), segs).filter((r) => !ruled.some((q) => q.length > 4 && inside(...mid(gridBox(r)), gridBox(q), 2)));
      const grids = [...ruled, ...colored].map((group) => ({ group, table: gridToTable(group, segs, pg) })).filter((t) => t.table);
      const multi = grids.filter((t) => t.table.cells.length > 1).sort((a, c) => (c.table.x1 - c.table.x0) * (c.table.y1 - c.table.y0) - (a.table.x1 - a.table.x0) * (a.table.y1 - a.table.y0));
      const single = grids.filter((t) => t.table.cells.length === 1);
      const accepted = [];
      for (const t of [...multi, ...single]) {
        const [cx, cy] = mid(t.table);
        const clash = accepted.some((o) => inside(cx, cy, o.table, 1) || (t.table.cells.length === 1 && inside(...mid(o.table), t.table, 1)));
        if (clash) continue;
        accepted.push(t);
        for (const r of t.group) r.parts.forEach((p) => usedZ.add(p));
      }
      // Garis di dalam tabel bertingkat ikut milik tabel luarnya.
      for (const t of accepted) for (const r of rules) if (r.a >= (r.o === 'h' ? t.table.x0 : t.table.y0) - 2 && inside(r.o === 'h' ? (r.a + r.b) / 2 : r.pos, r.o === 'h' ? r.pos : (r.a + r.b) / 2, t.table, 1)) usedZ.add(r);
      pg.tables = accepted.map((t) => t.table);
      const taken = new Set(pg.tables.flatMap((t) => [...t.used]));
      segs = segs.filter((s) => !taken.has(s));
    }
    rules = rules.filter((r) => !usedZ.has(r));

    // --- Bidang warna: latar sel, sorotan, latar paragraf ---
    const solid = g.fills.filter((f) => f.color !== 'FFFFFF' && f.alpha > 0.05);
    pg.fills = solid;
    const leftovers = [];
    for (const f of solid) {
      if (pg.tables.some((t) => inside(...mid(f), t, 1) && f.x1 - f.x0 <= t.x1 - t.x0 + 4)) continue;
      const on = segs.filter((s) => overlap(s.y0, s.y1, f.y0, f.y1) > (s.y1 - s.y0) * 0.5 && overlap(s.x0, s.x1, f.x0, f.x1) > 0);
      // Latar paragraf hanya bila semua teks sebarisnya ada di dalam bidang; selain itu bidangnya digambar apa adanya.
      const whole = segs.every((s) => overlap(s.y0, s.y1, f.y0, f.y1) < (s.y1 - s.y0) * 0.5 || (s.x0 >= f.x0 - 2 && s.x1 <= f.x1 + 2));
      const tint = blend(f);
      const mark = on.filter((s) => f.y1 - f.y0 <= s.size * 1.75 && f.x0 >= s.x0 - s.size && f.x1 <= s.x1 + s.size);
      if (mark.length && !options.keepText) {
        for (const s of mark) for (const c of s.chars) if (inside((c.x0 + c.x1) / 2, (c.y0 + c.y1) / 2, f)) c.mark = tint;
      } else if (on.length && whole && (f.x1 - f.x0) * (f.y1 - f.y0) < area * 0.45 && !options.keepText) pg.shades.push({ ...f, color: tint });
      else leftovers.push(f);
    }

    // --- Gambar vektor dan hiasan ---
    const artItems = [...g.art];
    const decorZ = [];
    if (options.keepText) {
      // Ratusan bidang kecil lebih ringan sebagai satu gambar daripada ratusan bentuk.
      const many = leftovers.length + rules.length > 400;
      pg.shapes = many ? { fills: [], rules: [] } : { fills: leftovers, rules };
      if (many) artItems.push({ ...pageBox, z: -1, zs: [...leftovers, ...rules].map((r) => r.z) });
    }
    else {
      for (const f of leftovers) {
        const backdrop = (f.x1 - f.x0) * (f.y1 - f.y0) > area * 0.45 || segs.some((s) => inside(...mid(s), f));
        if (backdrop) decorZ.push(f.z);
        else artItems.push(f);
      }
    }
    let clusters = artItems.length > 4000 ? [{ ...hullOf(artItems), zs: artItems.map((a) => a.z), n: artItems.length }] : clusterArt(artItems);
    if (!options.keepText) {
      const loose = [];
      const axes = [];
      for (const r of rules) {
        const box = r.o === 'h' ? { x0: r.a, x1: r.b, y0: r.pos, y1: r.pos } : { x0: r.pos, x1: r.pos, y0: r.a, y1: r.b };
        const host = clusters.find((c) => overlap(c.x0, c.x1, box.x0, box.x1) > -8 && overlap(c.y0, c.y1, box.y0, box.y1) > -8);
        if (host) axes.push({ ...box, z: r.z });
        else loose.push(r);
      }
      // Sumbu dan garis bantu menyatukan batang-batang grafik yang berjauhan.
      if (axes.length) clusters = clusterArt([...clusters.map((c) => ({ ...c, z: c.zs[0] })), ...axes]);
      const lines2 = mergeRules(loose);
      const frames = findGrids(lines2).flat();
      for (const r of lines2) {
        if (r.o === 'h' && r.b - r.a > 24 && !frames.includes(r)) pg.rules.push({ type: 'hr', x0: r.a, x1: r.b, y0: r.pos - r.w / 2, y1: r.pos + r.w / 2, w: r.w, color: r.color });
        else r.parts.forEach((p) => decorZ.push(p.z));
      }
    }
    for (const c of clusters) {
      const onTop = segs.filter((s) => inside(...mid(s), c));
      const letters = onTop.reduce((n, s) => n + s.chars.length, 0);
      const inTable = pg.tables.some((t) => overlap(t.x0, t.x1, c.x0, c.x1) > 4 && overlap(t.y0, t.y1, c.y0, c.y1) > 4);
      const size = (c.x1 - c.x0) * (c.y1 - c.y0);
      const box = { x0: Math.max(0, c.x0 - 1), y0: Math.max(0, c.y0 - 1), x1: Math.min(pg.width, c.x1 + 1), y1: Math.min(pg.height, c.y1 + 1) };
      if (options.keepText) {
        issues.figures++;
        if (options.noImages) continue;
        pg.images.push({ type: 'img', ...box, z: Math.min(...c.zs), vector: true, ...renderRegion(mupdf, list, box, origin, k, { withText: false, transparent: true, only: new Set(c.zs) }) });
        continue;
      }
      const decorative = inTable || size > area * 0.6 || (letters > 0 && (letters > 250 || c.n < 5)) || (c.x1 - c.x0 < 4 && c.y1 - c.y0 < 4);
      if (decorative) {
        decorZ.push(...c.zs);
        continue;
      }
      images.filter((i) => inside(...mid(i), box)).forEach((i) => i.parts.forEach((p) => destroyQuietly(p.image)));
      images = images.filter((i) => !inside(...mid(i), box));
      // Label sumbu dan legenda biasanya sedikit di luar bidang grafiknya.
      const labels = c.n >= 5 ? segs.filter((s) => s.x0 > c.x0 - 60 && s.x1 < c.x1 + 60 && overlap(s.y0, s.y1, c.y0 - 4, c.y1 + 4) > 0 && s.chars.length < 24 && (onTop.includes(s) || overlap(s.x0, s.x1, c.x0 - 8, c.x1 + 8) > 0)) : onTop;
      const full = labels.length ? hullOf([box, ...labels]) : box;
      pg.images.push({ type: 'img', ...full, z: Math.min(...c.zs), vector: true, alt: rowsOf(labels).map((r) => r.segs.map((s) => textOf(s.chars)).join(' ')).join('; '), ...renderRegion(mupdf, list, full, origin, k) });
      issues.figures++;
      if (labels.length) issues.figureText++;
      segs = segs.filter((s) => !labels.includes(s));
    }
    if (decorZ.length) {
      const box = { ...pageBox };
      pg.decor = { type: 'img', ...box, behind: true, ...renderRegion(mupdf, list, box, origin, k, { scale: 2, withText: false, transparent: true, only: new Set(decorZ) }) };
    }

    for (const img of images) {
      if (options.noImages) {
        img.parts.forEach((p) => destroyQuietly(p.image));
        issues.images++;
        continue;
      }
      const on = segs.filter((s) => inside(...mid(s), img));
      const link = linkBoxes.find((l) => inside(...mid(img), l) && inside(...mid(l), img));
      const out = { type: 'img', x0: img.x0, y0: img.y0, x1: img.x1, y1: img.y1, z: img.z, behind: on.length > 0, link: link?.target || '', ...renderImage(mupdf, img, origin, k) };
      img.parts.forEach((p) => destroyQuietly(p.image));
      const cell = pg.tables.flatMap((t) => t.cells).find((c) => inside(...mid(out), c));
      if (cell && !options.keepText) cell.images = [...(cell.images || []), out];
      else if (options.keepText || !inlineImage(out, segs)) pg.images.push(out);
      issues.images++;
    }
    pg.segs = segs;
    if (options.picture) pg.picture = options.picture(page, pg);
    return pg;
  } finally {
    destroyQuietly(list, page);
  }
}

/** Warna bidang tembus pandang di atas kertas putih. */
function blend(f) {
  if (f.alpha >= 0.99) return f.color;
  return f.color.replace(/../g, (h) => Math.round(255 - (255 - parseInt(h, 16)) * f.alpha).toString(16).padStart(2, '0').toUpperCase());
}

/** Ikon setinggi huruf ikut mengalir di dalam kalimatnya. */
function inlineImage(img, segs) {
  const h = img.y1 - img.y0;
  const host = segs.find((s) => h <= s.size * 1.9 && overlap(img.y0, img.y1, s.y0, s.y1) > h * 0.5 && img.x0 - s.x1 < s.size * 1.2 && s.x0 - img.x1 < s.size * 1.2);
  if (!host) return false;
  const near = host.chars[0];
  const c = { c: '￼', img, link: img.link, x0: img.x0, x1: img.x1, y0: host.y0, y1: host.y1, ox: img.x0, base: host.base, s: near.s };
  const at = host.chars.findIndex((q) => q.x0 >= img.x0);
  const chars = [...host.chars];
  if (at < 0) chars.push(spaceAfter(chars[chars.length - 1], c), c);
  else if (at === 0) chars.unshift(c, spaceAfter(c, chars[0]));
  else chars.splice(at, 0, c);
  Object.assign(host, makeSeg(chars));
  img.behind = false;
  return true;
}

/** Kata di depan nomor halaman: "Halaman 3", "Hal. : 3", "Lembar ke-3", "Page | 3", "Hlm. III-3". */
const PAGE_WORD = /(?<![\p{L}.])(halaman|hal|hlmn?|laman|lembar|muka surat|page|sheet|slide|folio|seite|p[aá]gina|第)[\s.:|–-]*((ke|no|nomor|number)[\s.:-]*)?([ivx]+\s?[-–]\s?)?$/iu;
/** "p. 3" dan "Pg. 3". Tanpa titik ("P 101") lazimnya kode, kecuali hitungannya mulai dari awal file; "P-101" dan "P101" selalu kode. */
const SHORT_PAGE_WORD = /(?<![\p{L}.])(?:pg|pag|p)(?:(\.)\s*|\s*[:|]\s*|\s+(?:[-–]\s+)?)(?:[ivx]+\s?[-–]\s?)?$/iu;
const AROUND_NUMBER = [/^[\s(]*([IVX]+|[1-9]\d?)\s?[-–]\s?$|^[\s\-–—~*([{<«]*$/, /^[\s\-–—~*)\]}>».]*((halaman|hal|pages?|lembar|sheets?|slides?)\.?\s*)?$/i];
/** Angka di belakang atau di bawah tulisan ini adalah nomor dokumen, walau naik satu per halaman. */
const CODE_LABEL = /(?<![\p{L}\d./@-])((no|nomor|nomer)(?!\p{L})\D{0,24}|(number|nr|kode|code|id|nip|nis|nim|nik|seri|serial|ref)\W*)$|[:#=]$/iu;
const SERIAL_DOC = /(?<!\p{L})(faktur|invoice|kuitansi|kwitansi|nota|tiket|ticket|voucher|receipt|sertifikat|certificate|slip|bukti|surat jalan)(?!\p{L})/iu;

/**
 * Seyakin apa angka ke-n sebuah baris, yang naik satu per halaman, memang nomor halaman: 2 = memakai kata "halaman" atau
 * berbentuk "3 dari 12", 1 = berdiri sendiri, 0 = bukan. Nomor faktur, tanggal, dan nol di depan harus tetap seperti aslinya.
 */
function pageNumberRank(texts, n, { start, first, above }) {
  const before = texts[0].slice(0, n).join('');
  const after = texts[0].slice(n + 1).join('');
  const total = /^\s*(?:\/|dari|of)\s*\d+/i.exec(after);
  if (total && !texts.every((t) => t[n + 2] === texts[0][n + 2] && Number(t[n]) <= Number(t[n + 2]))) return 0;
  const rest = after.slice(total?.[0].length || 0);
  if (texts.some((t) => /^0\d/.test(t[n])) || /^([\p{L}/]|[.,:-]\d)/u.test(rest)) return 0;
  const short = SHORT_PAGE_WORD.exec(before);
  if (PAGE_WORD.test(before) || (short && (short[1] || start === first))) return 2;
  // "Laporan - 3" baru dianggap bernomor halaman bila hitungannya mulai dari awal file.
  const edge = start === first ? /[\t|•·]|\s[-–—]\s(?!\d)/ : /[\t|•·]/;
  const own = before.split(edge).pop();
  if (!AROUND_NUMBER[0].test(own) || !AROUND_NUMBER[1].test(rest.split(edge)[0])) return 0;
  const label = before.slice(0, before.length - own.length).replace(/[\s|•·–—-]+$/, '');
  if (CODE_LABEL.test(label) || CODE_LABEL.test(above) || (start !== first && SERIAL_DOC.test(`${above} ${before} ${after}`))) return 0;
  if (total) return 2;
  return start > Math.max(999, first) ? 0 : 1;
}

/**
 * Kepala dan kaki halaman: baris di tepi atas/bawah yang sama di semua halaman (boleh tidak ada di halaman pertama).
 * Yang boleh berbeda hanya nomor halaman; baris dengan angka lain yang berubah (mis. nomor surat) dibiarkan di badan.
 */
function findRunning(pages) {
  const none = { header: null, footer: null };
  if (pages.length < 2) return none;
  const zones = {
    header: pages.map((pg) => rowsOf(pg.segs.filter((s) => s.y1 < pg.height * 0.14))),
    footer: pages.map((pg) => rowsOf(pg.segs.filter((s) => s.y0 > pg.height * 0.87)).reverse()),
  };
  // Judul bab yang berulang di awal halaman bukan kepala halaman; kepala halaman tidak lebih besar dari isi.
  const weight = new Map();
  for (const s of pages.flatMap((pg) => pg.segs)) weight.set(s.size, (weight.get(s.size) || 0) + s.chars.length);
  const body = [...weight].sort((a, b) => b[1] - a[1])[0]?.[0] || 11;
  const partsOf = (r) => r.segs.map((s) => textOf(s.chars)).join('\t').split(/(\d+)/);
  const first = pages[0].number;
  const found = { header: [], footer: [] };
  for (const zone of ['header', 'footer']) {
    const place = (pg, y) => (zone === 'header' ? y : pg.height - y);
    for (const row of zones[zone][1]) {
      if (row.size > body * 1.25) break;
      const parts = partsOf(row);
      const match = pages.map((pg, i) => zones[zone][i].find((r) => {
        if (Math.abs(place(pg, r.base) - place(pages[1], row.base)) > 3) return false;
        const other = partsOf(r);
        return other.length === parts.length && parts.every((t, n) => (n % 2 ? other[n] === t || Number(other[n]) - i === Number(t) - 1 : other[n] === t));
      }));
      const missing = match.filter((m) => !m).length;
      const onlyFirst = missing === 1 && !match[0] && pages.length > 2;
      const texts = match.map((m) => m && partsOf(m));
      const moving = parts.map((t, n) => n % 2 === 1 && texts.some((m) => m && m[n] !== t));
      // Nilai di halaman pertama. Semua angka yang berubah harus naik bersama di semua halaman.
      const start = moving.includes(true) ? Number(parts[moving.indexOf(true)]) - 1 : null;
      const steady = texts.every((m, i) => !m || m.every((t, n) => !moving[n] || Number(t) - i === start));
      if ((missing && !onlyFirst) || !steady || start < 0) break;
      const ranks = moving.flatMap((m, n) => {
        if (!m) return [];
        const seg = row.segs[parts.slice(0, n).join('').split('\t').length - 1];
        const above = pages[1].segs.filter((s) => s.y1 < seg.y0 + 2 && seg.y0 - s.y1 < seg.size && overlap(s.x0, s.x1, seg.x0, seg.x1) > 0).sort((a, b) => b.y1 - a.y1)[0];
        return [pageNumberRank(texts.filter(Boolean), n, { start, first, above: above ? textOf(above.chars).trim() : '' })];
      });
      if (ranks.includes(0)) break;
      found[zone].push({ match, moving, missingFirst: onlyFirst, start, rank: start === null ? 0 : Math.max(...ranks) + (start === first ? 0.5 : 0) });
    }
  }
  // Word hanya punya satu hitungan halaman: bila kepala dan kaki menghitung berbeda, yang lebih meyakinkan yang hidup.
  const best = [...found.header, ...found.footer].reduce((a, b) => (b.rank > a.rank ? b : a), { rank: 0 });
  const result = { ...none };
  for (const zone of ['header', 'footer']) {
    const odd = found[zone].findIndex((r) => r.rank && r.start !== best.start);
    const kept = odd < 0 ? found[zone] : found[zone].slice(0, odd);
    if (!kept.length || kept.some((m) => m.missingFirst !== kept[0].missingFirst)) continue;
    const start = kept.find((r) => r.rank)?.start ?? null;
    pages.forEach((pg, i) => {
      const segs = kept.flatMap((m) => m.match[i]?.segs || []);
      const gone = new Set(segs);
      pg.segs = pg.segs.filter((s) => !gone.has(s));
      pg[zone] = segs;
    });
    result[zone] = { first: !kept[0].missingFirst, start, moving: start === null ? null : kept.map((m) => m.moving) };
  }
  // Logo dan garis yang sama persis di tepi setiap halaman ikut menjadi kepala/kaki.
  for (const zone of ['header', 'footer']) {
    for (const key of ['images', 'rules']) {
      const at = (pg, it) => (zone === 'header' ? it.y1 < pg.height * 0.16 : it.y0 > pg.height * 0.86);
      for (const it of pages[1][key].filter((i) => !i.behind && at(pages[1], i))) {
        const twins = pages.map((pg) => pg[key].find((o) => !o.behind && Math.abs(o.x0 - it.x0) < 1.5 && Math.abs(o.x1 - it.x1) < 1.5 && Math.abs(o.y0 - it.y0) < 1.5 && (key === 'rules' || (o.data.length === it.data.length && o.data.equals(it.data)))));
        if (!twins.every(Boolean) || (result[zone] && !result[zone].first)) continue;
        result[zone] = result[zone] || { first: true, start: null, moving: null };
        pages.forEach((pg, i) => {
          pg[key] = pg[key].filter((o) => o !== twins[i]);
          pg[`${zone}Items`] = [...(pg[`${zone}Items`] || []), twins[i]];
        });
      }
    }
  }
  return result;
}

/** Perataan sel mengikuti kolomnya: angka yang sejajar di tepi kanan memang rata kanan walau selnya sempit. */
function alignCells(table) {
  const cols = new Map();
  for (const c of table.cells) {
    if (c.cs !== 1) continue;
    for (const p of c.blocks) if (p.type === 'p' && p.nLines === 1 && !p.marker && !p.tabs.length) cols.set(c.c, [...(cols.get(c.c) || []), p]);
  }
  for (const list of cols.values()) {
    if (list.length < 2) continue;
    const best = { left: median(list.map((p) => p.x0)), right: median(list.map((p) => p.x1)), center: median(list.map((p) => (p.x0 + p.x1) / 2)) };
    const at = { left: (p) => p.x0, right: (p) => p.x1, center: (p) => (p.x0 + p.x1) / 2 };
    const room = (key) => median(list.map((p) => (key === 'right' ? p.region.x1 - p.x1 : p.x0 - p.region.x0)));
    const share = (key) => list.filter((p) => Math.abs(at[key](p) - best[key]) < 1.2).length / list.length;
    // Isi yang sama lebar sejajar di kedua tepi; yang menentukan adalah tepi sel yang lebih dekat.
    const key = ['left', 'right', 'center'].reduce((a, b) => (share(b) > share(a) + 0.01 || (b === 'right' && share(b) > share(a) - 0.01 && room('right') < room('left') - 1) ? b : a));
    if (share(key) < 0.5) continue;
    for (const p of list) if (Math.abs(at[key](p) - best[key]) < 1.2) p.align = key;
  }
}

function finishTable(t, pg) {
  for (const c of t.cells) {
    const region = { x0: c.x0 + 2, x1: c.x1 - 2 };
    c.blocks = paragraphsOf(attachMarkers(c.segs), region);
    for (const line of pg.rotated.filter((l) => inside(...mid(l), c))) {
      line.used = true;
      c.vertical = c.segs.length ? 0 : Math.round(line.angle);
      c.blocks.push(rotatedParagraph(line, region));
    }
    for (const img of c.images || []) c.blocks.push({ type: 'figs', items: [img], ...hullOf([img]) });
    if (c.images) c.blocks.sort((a, b) => a.y0 - b.y0);
    const cover = pg.fills.filter((f) => inside(...mid(c), f, 0.5) && overlap(f.x0, f.x1, c.x0, c.x1) > (c.x1 - c.x0) * 0.6 && overlap(f.y0, f.y1, c.y0, c.y1) > (c.y1 - c.y0) * 0.5);
    if (cover.length) c.fill = blend(cover[cover.length - 1]);
    if (c.blocks.length) {
      const box = hullOf(c.blocks);
      const [a, b] = [box.y0 - c.y0, c.y1 - box.y1];
      c.valign = !t.ruled || a < 5 ? 'top' : Math.abs(a - b) < Math.max(3, a * 0.25) ? 'center' : b < a * 0.4 ? 'bottom' : 'top';
    }
    delete c.segs;
    delete c.images;
  }
  alignCells(t);
  delete t.used;
  return t;
}

function rotatedParagraph(line, region) {
  return {
    type: 'p',
    ...hullOf([line]),
    runs: toRuns(line.chars, line.size, line.oy).map((r) => ({ ...r, script: '' })),
    tabs: [],
    align: 'left',
    size: line.size,
    bold: false,
    nLines: 1,
    lead: line.size * 1.2,
    base0: line.y0 + line.size,
    base1: line.y0 + line.size,
    left: region.x0,
    first: region.x0,
    marker: null,
    region,
    rotated: true,
  };
}

/** Baris yang hampir selebar selnya: bantalan sel bawaan Office akan membungkus kata terakhirnya. */
const isTight = (p, c, spare = 6) => p.type === 'p' && p.nLines === 1 && !p.tabs.length && p.x1 - p.x0 > c.x1 - c.x0 - spare;

/** Benda-benda satu kolom, dari atas ke bawah → blok paragraf, tabel, gambar, garis. */
function flowBlocks(items, region, shades) {
  const out = [];
  let segs = [];
  const flush = () => {
    out.push(...paragraphsOf(segs, region));
    segs = [];
  };
  for (const it of [...items].sort((a, b) => (a.y0 + a.y1) / 2 - (b.y0 + b.y1) / 2)) {
    if (it.chars) segs.push(it);
    else {
      flush();
      const prev = out[out.length - 1];
      if (it.type === 'img') {
        if (prev?.type === 'figs' && overlap(prev.y0, prev.y1, it.y0, it.y1) > Math.min(prev.y1 - prev.y0, it.y1 - it.y0) * 0.5) {
          prev.items.push(it);
          prev.items.sort((a, b) => a.x0 - b.x0);
          Object.assign(prev, hullOf(prev.items));
        } else out.push({ type: 'figs', items: [it], ...hullOf([it]), region });
      } else out.push(it);
    }
  }
  flush();
  for (const p of out) {
    if (p.type !== 'p') continue;
    const bg = shades.find((s) => inside(...mid(p), s, 1));
    if (bg) p.shade = bg.color;
  }
  return out;
}

/** Garis isian di kanan sebuah label ("Nama : ______") menjadi bagian barisnya, bukan garis pemisah. */
function attachBlanks(pg) {
  const keep = [];
  for (const r of pg.rules) {
    const label = pg.segs.filter((s) => r.x0 >= s.x1 - 1 && r.y0 > s.base - 3 && r.y0 < s.base + s.size * 0.9).sort((a, b) => b.x1 - a.x1)[0];
    if (!label) {
      keep.push(r);
      continue;
    }
    const c = { c: '_', blank: true, x0: r.x0, x1: r.x1, y0: label.y0, y1: label.y1, ox: r.x0, base: label.base, s: label.chars[0].s };
    pg.segs.push({ ...hullOf([c]), chars: [c], size: label.size, base: label.base });
  }
  pg.rules = keep;
}

function pageBlocks(pg, region, eager) {
  attachBlanks(pg);
  let segs = attachMarkers(pg.segs);
  const open = findOpenTables(segs, eager);
  const taken = new Set(open.flatMap((t) => [...t.used]));
  segs = segs.filter((s) => !taken.has(s));
  for (const t of [...pg.tables, ...open]) finishTable(t, pg);
  const items = [...segs, ...pg.tables, ...open, ...pg.rules, ...pg.images.filter((i) => !i.behind)];
  const toBlocks = (bands, area) =>
    bands.flatMap((band) => {
      if (band.type === 'flow') {
        const inner = findOpenTables(band.items.filter((i) => i.chars), eager);
        const gone = new Set(inner.flatMap((t) => [...t.used]));
        inner.forEach((t) => finishTable(t, pg));
        return flowBlocks([...band.items.filter((i) => !gone.has(i)), ...inner], area, pg.shades);
      }
      const cols = band.cols.map((c) => ({ x0: c.x0, x1: c.x1, y0: c.y0, y1: c.y1, blocks: toBlocks(c.bands, { x0: c.x0, x1: c.x1 }) }));
      // Kolom bertingkat di dalam kolom dibaca berurutan; Word tidak punya kolom di dalam kolom.
      for (const c of cols) c.blocks = c.blocks.flatMap((b) => (b.type === 'cols' ? b.cols.flatMap((q) => q.blocks) : [b]));
      return [{ type: 'cols', ...hullOf(cols), cols }];
    });
  pg.blocks = toBlocks(bandsOf(items), region);
  for (const line of pg.rotated) if (!line.used) pg.blocks.push(rotatedParagraph(line, region));
  pg.open = open.length;
}

const runningBlocks = (pg, zone, region) => {
  const items = [...(pg[zone] || []), ...(pg[`${zone}Items`] || [])];
  return items.length ? flowBlocks(items, region, []) : [];
};

/** Tepi isi halaman; margin kanan disamakan dengan kiri bila teksnya tidak rata kanan. */
function contentRegion(pages) {
  const left = [];
  const right = [];
  const top = [];
  const bottom = [];
  for (const pg of pages) {
    const all = [...pg.segs.map((s) => ({ ...s, x0: leftOf(s) })), ...pg.tables, ...pg.images.filter((i) => !i.behind)];
    if (!all.length) continue;
    const box = hullOf(all);
    left.push(box.x0);
    right.push(pg.width - box.x1);
    top.push(box.y0);
    bottom.push(pg.height - box.y1);
  }
  if (!left.length) return { l: 56, r: 56, t: 56, b: 56 };
  const l = Math.max(0, Math.min(...left));
  const r = Math.max(0, Math.min(...right));
  return { l, r: Math.min(r, l), t: Math.max(0, Math.min(...top)), b: Math.max(0, Math.min(...bottom)) };
}

/** Pengenal teks untuk halaman hasil pindai; modulnya dimuat hanya bila diminta. */
function ocrReader(mupdf, language) {
  if (!language) return null;
  if (!/^(ind|eng|ind\+eng|eng\+ind)$/.test(language)) throw new Error('Bahasa OCR tidak dikenal. Pilih Indonesia, Inggris, atau keduanya.');
  let engine = null;
  try {
    engine = require('./pdf-ocr-engine');
  } catch (err) {
    if (err?.code !== 'MODULE_NOT_FOUND') throw err;
  }
  if (typeof engine?.recognizePage !== 'function') throw new Error('Mesin pengenal teks (OCR) tidak tersedia di pemasangan ini.');
  return (page) => engine.recognizePage(mupdf, page, { language, dpi: 300 });
}

const shortList = (pages) => `${pages.slice(0, 12).join(', ')}${pages.length > 12 ? `, dan ${pages.length - 12} halaman lain` : ''}`;

/** Buka, baca, dan susun dokumen. Mengembalikan { pages, running, body, stats, warnings, scannedPages }. */
async function analyzeDocument({ filePath, password = '', pageRange = '', ocr = false }, onProgress, options = {}) {
  const mupdf = await core.getMuPDF();
  const pdfDoc = core.openAuthenticatedPdf(mupdf, filePath, password);
  const issues = { glyphs: 0, unmapped: 0, badLinks: 0, figures: 0, figureText: 0, images: 0, ocrPages: [], ocrEmpty: [], scanBacks: [] };
  const pages = [];
  let repaired = false;
  try {
    repaired = pdfDoc.wasRepaired();
    const total = pdfDoc.countPages();
    const indices = core.parsePageRange(pageRange, total);
    if (!indices.length) throw new Error('Dokumen ini tidak punya halaman yang bisa dikonversi.');
    const reader = ocrReader(mupdf, ocr);
    for (const [n, index] of indices.entries()) {
      onProgress?.({ current: n + 1, total: indices.length, stage: 'read', message: `Membaca halaman ${index + 1}…` });
      pages.push(await readPage(mupdf, pdfDoc, index, { ...options, ocr: reader, picture: options.picture && ((page, pg) => options.picture(mupdf, page, pg)) }, issues));
      await nextTick();
    }
  } finally {
    destroyQuietly(pdfDoc);
  }
  onProgress?.({ current: pages.length, total: pages.length, stage: 'write', message: 'Menyusun dokumen…' });
  const running = options.running ? findRunning(pages) : { header: null, footer: null };
  const margins = new Map();
  for (const pg of pages) {
    const key = `${Math.round(pg.width)}x${Math.round(pg.height)}`;
    if (!margins.has(key)) margins.set(key, contentRegion(pages.filter((q) => `${Math.round(q.width)}x${Math.round(q.height)}` === key)));
    pg.sizeKey = key;
    pg.margin = margins.get(key);
    pg.region = { x0: pg.margin.l, x1: pg.width - pg.margin.r };
    pageBlocks(pg, pg.region, options.eager);
    pg.headerBlocks = runningBlocks(pg, 'header', pg.region);
    pg.footerBlocks = runningBlocks(pg, 'footer', pg.region);
    await nextTick();
  }
  const { body, stats } = classify(pages);
  const scannedPages = pages.filter((p) => p.scanned).map((p) => p.number);
  const unread = scannedPages.filter((n) => !issues.ocrPages.includes(n));
  const tablesOf = (blocks) => blocks.flatMap((b) => (b.type === 'table' ? [b] : b.type === 'cols' ? b.cols.flatMap((c) => tablesOf(c.blocks)) : []));
  const warnings = [];
  if (repaired) warnings.push('File PDF ini rusak dan dibaca lewat perbaikan otomatis. Bandingkan hasilnya dengan aslinya; sebagian isi mungkin hilang.');
  if (unread.length) {
    warnings.push(
      ocr
        ? `Tidak ada teks yang dikenali di halaman ${shortList(unread)}; halaman itu hanya berisi gambar.`
        : `Halaman ${shortList(unread)} berisi gambar tanpa teks (hasil pindai), jadi teksnya tidak bisa diedit. Ulangi dengan OCR menyala agar teksnya dikenali.`
    );
  }
  const stamped = ocr ? [] : pages.filter((p) => p.stamped).map((p) => p.number);
  if (stamped.length) warnings.push(`Halaman ${shortList(stamped)} hampir seluruhnya gambar dan hanya sedikit teksnya yang bisa diedit. Bila itu hasil pindai, ulangi dengan OCR menyala agar tulisan di gambarnya ikut dikenali.`);
  if (issues.ocrPages.length) warnings.push(`Teks halaman ${shortList(issues.ocrPages)} berasal dari pengenalan gambar (OCR). Periksa kembali angka dan nama.`);
  if (issues.scanBacks.length && !options.keepBack) warnings.push(`Gambar pindaian di belakang teks halaman ${shortList(issues.scanBacks)} tidak disertakan karena teksnya sudah dibuat bisa diedit. Foto, tanda tangan, atau cap di gambar itu hanya ada di PDF aslinya.`);
  if (issues.unmapped > Math.max(3, issues.glyphs * 0.02)) warnings.push('Sebagian huruf di PDF ini tidak punya padanan teks, jadi hasilnya bisa berisi tanda tanya atau kotak. Coba ulangi dengan OCR dari salinan bergambar.');
  if (issues.figureText) warnings.push(`${issues.figureText} grafik atau diagram dijadikan gambar; tulisan di dalamnya ikut gambar dan disalin ke teks alternatifnya.`);
  if (issues.badLinks) warnings.push(`${issues.badLinks} tautan tidak dibawa karena tujuannya bukan alamat web, email, atau halaman dokumen ini.`);
  return {
    pages,
    running,
    body,
    warnings,
    scannedPages,
    title: cleanText(path.basename(filePath, path.extname(filePath))),
    stats: { pages: pages.length, ...stats, tables: pages.reduce((n, p) => n + tablesOf(p.blocks).length, 0), images: issues.images + issues.figures },
    tablesOf,
  };
}

/** Tulis berkas jadi dan bentuk hasil yang sama untuk semua format. */
function finish(doc, bytes, { filePath, outputPath }, ext, extra = {}) {
  const finalPath = core.resolveSavePath(outputPath, core.siblingPath(filePath, '', ext));
  if (path.resolve(finalPath).toLowerCase() === path.resolve(filePath).toLowerCase()) throw new Error('Lokasi simpan sama dengan file PDF sumber. Pilih nama lain.');
  core.writeFileAtomically(finalPath, bytes);
  return {
    ok: true,
    outputPath: finalPath,
    outputFileName: path.basename(finalPath),
    outputSize: bytes.length,
    pageCount: doc.pages.length,
    scannedPages: doc.scannedPages,
    stats: doc.stats,
    warnings: doc.warnings,
    ...extra,
  };
}

function checkMode(value, allowed, label) {
  if (!allowed.includes(value)) throw new Error(`${label} "${value}" tidak dikenal. Pilihan: ${allowed.join(', ')}.`);
}

// ============================================================================
// 6. WORD
// ============================================================================
const twip = (pt) => Math.round(pt * 20);
const emu = (pt) => Math.round(pt * 12700);
/** Posisi garis dasar di dalam baris setinggi persis L di Word. */
const ASCENT = 0.8;

let docxLib = null;
const docx = () => (docxLib = docxLib || require('docx'));

class WordWriter {
  constructor(doc) {
    this.doc = doc;
    this.lists = new Map();
    this.shapeId = 5000;
    this.targets = new Set();
    for (const pg of doc.pages) for (const zone of ['blocks', 'headerBlocks', 'footerBlocks']) eachParagraph(pg[zone], (p) => p.runs.forEach((r) => r.link?.startsWith('#') && this.targets.add(r.link.slice(1))));
    this.known = new Set(doc.pages.map((pg) => `hal-${pg.number}`));
  }

  runProps(r) {
    const { ShadingType } = docx();
    return {
      font: r.s.font,
      size: Math.max(2, Math.round((r.script ? r.s.size / 0.65 : r.s.size) * 2)),
      color: r.s.color,
      ...(r.s.bold && { bold: true }),
      ...(r.s.italic && { italics: true }),
      ...(r.u && { underline: { type: 'single' } }),
      ...(r.st && { strike: true }),
      ...(r.script === 'sup' && { superScript: true }),
      ...(r.script === 'sub' && { subScript: true }),
      ...(r.mark && { shading: { type: ShadingType.CLEAR, color: 'auto', fill: r.mark } }),
    };
  }

  /** Run → anak paragraf docx, dikelompokkan per tautan. `numbers` = giliran angka yang berupa nomor halaman. */
  runs(list, numbers = null) {
    const { TextRun, ImageRun, ExternalHyperlink, InternalHyperlink, PageNumber } = docx();
    const one = (r) => {
      if (r.image) return [new ImageRun(this.imageOptions(r.image))];
      const props = r.s ? this.runProps(r) : {};
      if (!numbers || r.tab) return [new TextRun({ ...props, text: r.text })];
      return r.text.split(/(\d+)/).filter((t) => t !== '').map((t) => (/^\d+$/.test(t) && numbers.shift() ? new TextRun({ ...props, children: [PageNumber.CURRENT] }) : new TextRun({ ...props, text: t })));
    };
    const out = [];
    for (let i = 0; i < list.length; ) {
      const link = list[i].link || '';
      const group = [];
      while (i < list.length && (list[i].link || '') === link) group.push(...one(list[i++]));
      if (!link) out.push(...group);
      else if (!link.startsWith('#')) out.push(new ExternalHyperlink({ link, children: group }));
      else if (this.known.has(link.slice(1))) out.push(new InternalHyperlink({ anchor: link.slice(1), children: group }));
      else out.push(...group);
    }
    return out;
  }

  imageOptions(img, floating = null) {
    const alt = img.alt || 'Gambar';
    return {
      type: img.mime === 'image/jpeg' ? 'jpg' : 'png',
      data: img.data,
      transformation: { width: Math.max(1, ((img.x1 - img.x0) * 4) / 3), height: Math.max(1, ((img.y1 - img.y0) * 4) / 3) },
      altText: { title: '', name: 'Gambar', description: cleanText(alt).slice(0, 2000) },
      ...(floating && { floating }),
    };
  }

  /** Gambar yang menempel di tempatnya pada halaman, di belakang teks. */
  placed(img, z = 1) {
    const { ImageRun, HorizontalPositionRelativeFrom, VerticalPositionRelativeFrom, TextWrappingType } = docx();
    return new ImageRun(
      this.imageOptions(img, {
        horizontalPosition: { relative: HorizontalPositionRelativeFrom.PAGE, offset: emu(img.x0) },
        verticalPosition: { relative: VerticalPositionRelativeFrom.PAGE, offset: emu(img.y0) },
        wrap: { type: TextWrappingType.NONE },
        behindDocument: true,
        allowOverlap: true,
        zIndex: z,
      })
    );
  }

  /** Bentuk persegi/garis (atau teks miring) sebagai objek gambar Word asli, bukan gambar titik. */
  shape({ x0, y0, x1, y1, color, z = 1, angle = 0, text = null }) {
    const { ImportedXmlComponent } = docx();
    const id = this.shapeId++;
    const size = `cx="${Math.max(1, emu(x1 - x0))}" cy="${Math.max(1, emu(y1 - y0))}"`;
    const rot = angle ? ` rot="${Math.round((((angle % 360) + 360) % 360) * 60000)}"` : '';
    const body = text
      ? `<wps:txbx><w:txbxContent><w:p><w:pPr><w:spacing w:before="0" w:after="0"/></w:pPr>${text}</w:p></w:txbxContent></wps:txbx><wps:bodyPr wrap="none" lIns="0" tIns="0" rIns="0" bIns="0"><a:noAutofit/></wps:bodyPr>`
      : '<wps:bodyPr/>';
    const fill = color ? `<a:solidFill><a:srgbClr val="${color}"/></a:solidFill>` : '<a:noFill/>';
    const xml =
      '<w:r xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" ' +
      'xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ' +
      'xmlns:wps="http://schemas.microsoft.com/office/word/2010/wordprocessingShape"><mc:AlternateContent><mc:Choice Requires="wps"><w:drawing>' +
      `<wp:anchor distT="0" distB="0" distL="0" distR="0" simplePos="0" relativeHeight="${z}" behindDoc="${text ? 0 : 1}" locked="0" layoutInCell="1" allowOverlap="1"><wp:simplePos x="0" y="0"/>` +
      `<wp:positionH relativeFrom="page"><wp:posOffset>${emu(x0)}</wp:posOffset></wp:positionH><wp:positionV relativeFrom="page"><wp:posOffset>${emu(y0)}</wp:posOffset></wp:positionV>` +
      `<wp:extent ${size}/><wp:effectExtent l="0" t="0" r="0" b="0"/><wp:wrapNone/><wp:docPr id="${id}" name="${text ? 'Teks' : 'Bentuk'} ${id}"/><wp:cNvGraphicFramePr/>` +
      `<a:graphic><a:graphicData uri="http://schemas.microsoft.com/office/word/2010/wordprocessingShape"><wps:wsp><wps:cNvSpPr${text ? ' txBox="1"' : ''}/><wps:spPr><a:xfrm${rot}><a:off x="0" y="0"/><a:ext ${size}/></a:xfrm>` +
      `<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>${fill}<a:ln><a:noFill/></a:ln></wps:spPr>${body}</wps:wsp></a:graphicData></a:graphic></wp:anchor></w:drawing></mc:Choice></mc:AlternateContent></w:r>`;
    return ImportedXmlComponent.fromXmlString(xml);
  }

  /** Penomoran Word asli: nomornya ikut bergeser saat pengguna menambah butir. */
  listLevel(p) {
    const { AlignmentType } = docx();
    const reference = `daftar-${p.list.id}`;
    const { level } = p.list;
    if (!this.lists.has(reference)) {
      const { s } = { s: p.marker.style };
      this.lists.set(reference, {
        reference,
        levels: [{
          level,
          format: p.list.kind,
          text: p.list.kind === 'bullet' ? p.list.text : p.list.pattern.replace('%', `%${level + 1}`),
          start: p.list.start,
          alignment: AlignmentType.LEFT,
          style: {
            run: { font: s.font, size: Math.round(s.size * 2), color: s.color, bold: s.bold, italics: s.italic },
            paragraph: { indent: { left: twip(Math.max(0, p.left - p.region.x0)), hanging: twip(Math.max(0, p.left - p.first)) } },
          },
        }],
      });
    }
    return { reference, level };
  }

  paragraph(p, ctx, extra = {}) {
    const { Paragraph, AlignmentType, LineRuleType, TabStopType, ShadingType } = docx();
    const L = Math.max(p.lead, p.size);
    // Teks yang aslinya miring atau tegak tidak punya tempat mendatar sendiri: ditulis berurutan.
    const before = p.rotated ? 0 : Math.max(0, p.base0 - ASCENT * L - ctx.y);
    ctx.y = p.rotated ? ctx.y + L : p.base1 + (1 - ASCENT) * L;
    const left = p.left - p.region.x0;
    const first = p.first - p.left;
    const hasImage = p.runs.some((r) => r.image);
    const align = { left: AlignmentType.LEFT, right: AlignmentType.RIGHT, center: AlignmentType.CENTER, justify: AlignmentType.BOTH }[p.align];
    const indent = p.align === 'center' || p.align === 'right' ? {} : {
      ...(Math.abs(left) > 0.5 && { left: twip(left) }),
      ...(first > 0.5 && { firstLine: twip(first) }),
      ...(first < -0.5 && { hanging: twip(-first) }),
    };
    return new Paragraph({
      ...(p.heading && { heading: `Heading${p.heading}` }),
      alignment: align,
      indent,
      spacing: { before: twip(before), after: 0, line: twip(L), lineRule: hasImage ? LineRuleType.AT_LEAST : LineRuleType.EXACT },
      ...(p.tabs.length && { tabStops: p.tabs.map((t) => ({ type: t.align === 'right' ? TabStopType.RIGHT : TabStopType.LEFT, position: twip(Math.max(0, t.x - p.region.x0)) })) }),
      ...(p.list && { numbering: this.listLevel(p) }),
      ...(p.shade && { shading: { type: ShadingType.CLEAR, color: 'auto', fill: p.shade } }),
      ...extra.props,
      children: [...(extra.lead || []), ...this.runs(p.runs, extra.numbers)],
    });
  }

  spacer(height, extra = {}) {
    const { Paragraph, LineRuleType, TextRun } = docx();
    return new Paragraph({
      spacing: { before: 0, after: 0, line: Math.max(20, twip(height)), lineRule: LineRuleType.EXACT },
      ...extra.props,
      children: extra.lead?.length ? extra.lead : [new TextRun({ text: '', size: 2 })],
    });
  }

  table(t) {
    const { Table, TableRow, TableCell, WidthType, TableLayoutType, BorderStyle, HeightRule, VerticalAlign, ShadingType, TextDirection } = docx();
    const none = { style: BorderStyle.NONE, size: 0, color: 'auto' };
    const line = (b) => (b ? { style: BorderStyle.SINGLE, size: clamp(Math.round(b.w * 8), 2, 48), color: b.color } : none);
    const widths = t.xs.slice(1).map((x, i) => Math.max(20, twip(x - t.xs[i])));
    const rows = t.ys.slice(1).map((y, r) => {
      const cells = t.cells.filter((c) => c.r === r);
      return new TableRow({
        height: { value: Math.max(20, twip(y - t.ys[r])), rule: HeightRule.ATLEAST },
        cantSplit: true,
        children: cells.map((c) => {
          const ctx = { y: c.y0 + (c.valign === 'top' ? 0 : 1e6) };
          const children = this.blocks(c.blocks, ctx);
          const pad = c.blocks.some((p) => isTight(p, c)) ? 0 : 40;
          return new TableCell({
            children: children.length ? children : [this.spacer(1)],
            width: { size: widths.slice(c.c, c.c + c.cs).reduce((a, b) => a + b, 0), type: WidthType.DXA },
            ...(c.cs > 1 && { columnSpan: c.cs }),
            ...(c.rs > 1 && { rowSpan: c.rs }),
            borders: { top: line(c.border.top), bottom: line(c.border.bottom), left: line(c.border.left), right: line(c.border.right) },
            margins: { top: 0, bottom: 0, left: pad, right: pad, marginUnitType: WidthType.DXA },
            verticalAlign: { center: VerticalAlign.CENTER, bottom: VerticalAlign.BOTTOM }[c.valign] || VerticalAlign.TOP,
            ...(c.fill && { shading: { type: ShadingType.CLEAR, color: 'auto', fill: c.fill } }),
            ...(Math.abs(c.vertical || 0) === 90 && { textDirection: c.vertical > 0 ? TextDirection.TOP_TO_BOTTOM_RIGHT_TO_LEFT : TextDirection.BOTTOM_TO_TOP_LEFT_TO_RIGHT }),
          });
        }),
      });
    });
    return new Table({
      rows,
      columnWidths: widths,
      width: { size: widths.reduce((a, b) => a + b, 0), type: WidthType.DXA },
      layout: TableLayoutType.FIXED,
      indent: { size: twip(t.x0 - (t.regionX0 ?? t.x0)), type: WidthType.DXA },
      borders: { top: none, bottom: none, left: none, right: none, insideHorizontal: none, insideVertical: none },
    });
  }

  /** Blok → anak docx. ctx.y = batas bawah yang sudah terisi; ctx.pending = tambahan untuk paragraf pertama. */
  blocks(list, ctx) {
    const { Paragraph, TextRun, ImageRun, ExternalHyperlink, LineRuleType, BorderStyle, AlignmentType, TabStopType } = docx();
    const out = [];
    const take = () => {
      const e = ctx.pending || {};
      ctx.pending = null;
      return e;
    };
    let afterTable = false;
    for (const b of list) {
      if (b.type === 'p') {
        out.push(this.paragraph(b, ctx, { ...take(), numbers: ctx.numbers }));
        afterTable = false;
      } else if (b.type === 'table') {
        const gap = b.y0 - ctx.y;
        // Dua tabel yang bersentuhan akan dilebur Word menjadi satu bila tidak ada paragraf di antaranya.
        if (ctx.pending || afterTable || gap > 2) out.push(this.spacer(Math.max(1, gap), take()));
        b.regionX0 = ctx.x0 ?? b.x0;
        out.push(this.table(b));
        ctx.y = b.y1;
        afterTable = true;
      } else if (b.type === 'figs') {
        const extra = take();
        const before = clamp(b.y0 - ctx.y, 0, 700);
        const region = b.region || { x0: ctx.x0 ?? b.x0, x1: b.x1 };
        const centered = Math.abs((b.x0 + b.x1) / 2 - (region.x0 + region.x1) / 2) < 4 && b.x0 - region.x0 > 8;
        const tabs = centered ? [] : b.items.slice(1).filter((i, n) => i.x0 - b.items[n].x1 > 1).map((i) => ({ type: TabStopType.LEFT, position: twip(i.x0 - region.x0) }));
        const pics = b.items.flatMap((i, n) => {
          const run = new ImageRun(this.imageOptions(i));
          const item = i.link && !i.link.startsWith('#') ? new ExternalHyperlink({ link: i.link, children: [run] }) : run;
          const apart = n > 0 && i.x0 - b.items[n - 1].x1 > 1;
          return apart ? [new TextRun({ text: centered ? ' ' : '\t' }), item] : [item];
        });
        out.push(
          new Paragraph({
            alignment: centered ? AlignmentType.CENTER : AlignmentType.LEFT,
            ...(!centered && b.x0 - region.x0 > 0.5 && { indent: { left: twip(b.x0 - region.x0) } }),
            ...(tabs.length && { tabStops: tabs }),
            spacing: { before: twip(before), after: 0, line: 240, lineRule: LineRuleType.AUTO },
            ...extra.props,
            children: [...(extra.lead || []), ...pics],
          })
        );
        ctx.y = b.y1 + 2;
        afterTable = false;
      } else if (b.type === 'hr') {
        const x0 = ctx.x0 ?? b.x0;
        const x1 = ctx.x1 ?? b.x1;
        const height = Math.max(1, b.y0 - ctx.y);
        const extra = take();
        // Bingkai bawah dua paragraf berurutan yang sama dilebur Word menjadi satu garis.
        if (out.length && list[list.indexOf(b) - 1]?.type === 'hr') out.push(this.spacer(1));
        out.push(this.spacer(height, {
          ...extra,
          props: {
            ...extra.props,
            indent: { left: twip(Math.max(0, b.x0 - x0)), right: twip(Math.max(0, x1 - b.x1)) },
            border: { bottom: { style: BorderStyle.SINGLE, size: clamp(Math.round(b.w * 8), 2, 48), color: b.color, space: 0 } },
          },
        }));
        ctx.y = Math.max(ctx.y + 1, b.y1);
        afterTable = false;
      }
    }
    if (list.length && list[list.length - 1].type === 'table') out.push(this.spacer(1));
    return out;
  }

  /** Isi yang menempel pada halaman: hiasan, gambar di belakang teks, dan penanda tujuan tautan. */
  pageLead(pg) {
    const { Bookmark, TextRun } = docx();
    const lead = [];
    if (this.targets.has(`hal-${pg.number}`)) lead.push(new Bookmark({ id: `hal-${pg.number}`, children: [new TextRun({ text: '' })] }));
    pg.images.filter((i) => i.behind).forEach((i, n) => lead.push(this.placed(i, n + 1)));
    if (pg.decor) lead.push(this.placed(pg.decor, 100));
    return lead;
  }

  sectionProps(pg, type, cols) {
    const { PageOrientation, Column } = docx();
    const wide = pg.width > pg.height;
    const { margin } = pg;
    const head = pg.headerBlocks.length ? hullOf(pg.headerBlocks) : null;
    const foot = pg.footerBlocks.length ? hullOf(pg.footerBlocks) : null;
    return {
      type,
      page: {
        // docx menukar lebar dan tinggi sendiri untuk halaman mendatar.
        size: { width: twip(wide ? pg.height : pg.width), height: twip(wide ? pg.width : pg.height), orientation: wide ? PageOrientation.LANDSCAPE : PageOrientation.PORTRAIT },
        margin: {
          left: twip(margin.l),
          right: twip(margin.r),
          top: twip(margin.t),
          // Sedikit ruang cadangan: beda lebar huruf tidak boleh menumpahkan baris terakhir ke halaman kosong.
          bottom: twip(clamp(margin.b - 24, 14, Math.max(14, margin.b))),
          header: twip(head ? head.y0 : Math.min(36, margin.t)),
          footer: twip(foot ? pg.height - foot.y1 : Math.min(36, margin.b)),
          gutter: 0,
        },
      },
      ...(cols && {
        column: {
          count: cols.length,
          equalWidth: false,
          children: cols.map((c, i) => {
            const gap = cols[i + 1] ? cols[i + 1].x0 - c.x1 : 0;
            // Dua titik cadangan: pembulatan lebar huruf tidak boleh membungkus baris yang semula pas.
            return new Column({ width: twip(c.x1 - c.x0 + 2), space: twip(Math.max(0, gap - 2)) });
          }),
        },
      }),
    };
  }

  editable() {
    const { SectionType, ColumnBreak, Paragraph, LineRuleType } = docx();
    const sections = [];
    let cur = null;
    for (const pg of this.doc.pages) {
      const groups = [];
      for (const b of pg.blocks) {
        const last = groups[groups.length - 1];
        if (b.type === 'cols') groups.push(b);
        else if (last?.type === 'flow') last.blocks.push(b);
        else groups.push({ type: 'flow', blocks: [b] });
      }
      if (!groups.length) groups.push({ type: 'flow', blocks: [] });
      let y = pg.margin.t;
      groups.forEach((g, n) => {
        const key = g.type === 'flow' ? pg.sizeKey : `${pg.sizeKey}|${pg.number}|${n}`;
        const opening = n === 0;
        const fresh = !cur || cur.key !== key;
        if (fresh) {
          const type = opening ? SectionType.NEXT_PAGE : SectionType.CONTINUOUS;
          cur = { key, pg, properties: this.sectionProps(pg, type, g.cols), children: [] };
          sections.push(cur);
        }
        const pending = opening ? { lead: this.pageLead(pg), props: fresh ? {} : { pageBreakBefore: true } } : null;
        const empty = (b) => !b.length;
        if (g.type === 'flow') {
          const ctx = { y, x0: pg.region.x0, x1: pg.region.x1, pending };
          const kids = this.blocks(g.blocks, ctx);
          if (empty(kids)) kids.push(this.spacer(1, ctx.pending || {}));
          cur.children.push(...kids);
          y = ctx.y;
        } else {
          let bottom = y;
          g.cols.forEach((c, i) => {
            const ctx = { y, x0: c.x0, x1: c.x1, pending: i === 0 ? pending : null };
            // Pemisah kolom menjadi paragraf kecil sendiri supaya tabel atau gambar juga bisa memulai kolom.
            if (i > 0) cur.children.push(new Paragraph({ spacing: { before: 0, after: 0, line: 20, lineRule: LineRuleType.EXACT }, children: [new ColumnBreak()] }));
            cur.children.push(...this.blocks(c.blocks, ctx));
            bottom = Math.max(bottom, ctx.y);
          });
          y = bottom;
        }
      });
    }
    this.addRunning(sections);
    return sections;
  }

  /** Kepala/kaki halaman asli Word, dengan nomor halaman yang hidup. */
  addRunning(sections) {
    const { Header, Footer, Paragraph } = docx();
    const { running, pages } = this.doc;
    const first = sections[0];
    for (const [zone, Cls, key] of [['header', Header, 'headers'], ['footer', Footer, 'footers']]) {
      const info = running[zone];
      if (!info) continue;
      const pg = pages[info.first ? 0 : 1];
      const rows = zone === 'footer' ? [...(info.moving || [])].reverse() : info.moving || [];
      const list = pg[`${zone}Blocks`];
      const ctx = { y: list.length ? hullOf(list).y0 : 0, x0: pg.region.x0, x1: pg.region.x1, numbers: info.start === null ? null : rows.flatMap((m) => m.filter((_, i) => i % 2 === 1)) };
      const children = this.blocks(list, ctx);
      first[key] = { default: new Cls({ children }) };
      if (!info.first) {
        first[key].first = new Cls({ children: [new Paragraph({ children: [] })] });
        first.properties.titlePage = true;
      }
      if (info.start !== null && info.start !== 1) first.properties.page.pageNumbers = { start: info.start };
    }
    // Halaman pertama yang hanya kehilangan salah satu dari kepala/kaki tetap harus menampilkan yang lain.
    if (first.properties.titlePage) {
      for (const [zone, Cls, key] of [['header', Header, 'headers'], ['footer', Footer, 'footers']]) {
        if (running[zone]?.first) first[key].first = new Cls({ children: this.blocks(pages[0][`${zone}Blocks`], { y: 0, x0: pages[0].region.x0, x1: pages[0].region.x1 }) });
      }
    }
  }

  /** Tata letak presisi: setiap baris di bingkai teks pada posisinya, garis dan bidang sebagai bentuk. */
  layout() {
    const { Paragraph, SectionType, LineRuleType, HeightRule, FrameAnchorType, FrameWrap, TextRun } = docx();
    return this.doc.pages.map((pg) => {
      const anchors = this.pageLead({ ...pg, images: [], decor: null });
      pg.images.forEach((i) => anchors.push(this.placed(i, 10 + i.z)));
      for (const f of pg.shapes.fills) anchors.push(this.shape({ ...f, color: blend(f), z: 10 + f.z }));
      for (const r of pg.shapes.rules) {
        const box = r.o === 'h' ? { x0: r.a, x1: r.b, y0: r.pos - r.w / 2, y1: r.pos + r.w / 2 } : { x0: r.pos - r.w / 2, x1: r.pos + r.w / 2, y0: r.a, y1: r.b };
        anchors.push(this.shape({ ...box, color: r.color, z: 10 + r.z }));
      }
      for (const line of pg.rotated) anchors.push(this.rotatedText(line));
      const order = readingOrder(pg.segs);
      const frames = order.map((s) => {
        const L = s.size * 1.22;
        // Lebar bingkai sampai tetangga sebarisnya: baris yang membungkus di bingkai setinggi satu baris akan hilang.
        const next = Math.min(pg.width, ...order.filter((o) => o !== s && o.x0 >= s.x1 - 1 && overlap(o.y0, o.y1, s.y0, s.y1) > 1).map((o) => o.x0 - 1));
        const width = Math.max(s.x1 - s.x0 + 2, Math.min(next - s.x0, (s.x1 - s.x0) * 1.25 + 12));
        return new Paragraph({
          frame: {
            type: 'absolute',
            position: { x: twip(s.x0), y: twip(s.base - ASCENT * L) },
            width: twip(width),
            height: twip(L),
            rule: HeightRule.EXACT,
            wrap: FrameWrap.AROUND,
            anchor: { horizontal: FrameAnchorType.PAGE, vertical: FrameAnchorType.PAGE },
          },
          spacing: { before: 0, after: 0, line: twip(L), lineRule: LineRuleType.EXACT },
          children: this.runs(toRuns(s.chars, s.size, s.base)),
        });
      });
      return {
        properties: { ...this.sectionProps({ ...pg, margin: { l: 28, r: 28, t: 28, b: 28 }, headerBlocks: [], footerBlocks: [] }, SectionType.NEXT_PAGE, null) },
        children: [...frames, new Paragraph({ spacing: { before: 0, after: 0, line: 20, lineRule: LineRuleType.EXACT }, children: anchors.length ? anchors : [new TextRun({ text: '', size: 2 })] })],
      };
    });
  }

  rotatedText(line) {
    const { along, across, cx, cy } = rotatedBox(line);
    const runs = toRuns(line.chars, line.size, line.oy)
      .map((r) => `<w:r><w:rPr><w:rFonts w:ascii="${escapeXml(r.s.font)}" w:hAnsi="${escapeXml(r.s.font)}" w:cs="${escapeXml(r.s.font)}"/>${r.s.bold ? '<w:b/>' : ''}${r.s.italic ? '<w:i/>' : ''}<w:color w:val="${r.s.color}"/><w:sz w:val="${Math.round(r.s.size * 2)}"/></w:rPr><w:t xml:space="preserve">${escapeXml(r.text)}</w:t></w:r>`)
      .join('');
    return this.shape({ x0: cx - along / 2, x1: cx + along / 2, y0: cy - across / 2, y1: cy + across / 2, color: '', angle: line.angle, text: runs, z: 9000 });
  }

  async pack(sections) {
    const { Document, Packer } = docx();
    const { doc } = this;
    const fonts = new Map();
    for (const pg of doc.pages) eachParagraph(pg.blocks, (p) => p.runs.forEach((r) => r.s && fonts.set(r.s.font, (fonts.get(r.s.font) || 0) + r.text.length)));
    const font = [...fonts].sort((a, b) => b[1] - a[1])[0]?.[0] || 'Calibri';
    const plainHeading = { run: { font }, paragraph: { spacing: { before: 0, after: 0 } } };
    const file = new Document({
      creator: 'PDF Studio Pro',
      title: doc.title,
      styles: {
        default: {
          document: { run: { font, size: Math.max(2, Math.round(doc.body * 2)) } },
          ...Object.fromEntries([1, 2, 3, 4, 5, 6].map((n) => [`heading${n}`, plainHeading])),
        },
      },
      ...(this.lists.size && { numbering: { config: [...this.lists.values()] } }),
      sections,
    });
    const bytes = await Packer.toBuffer(file);
    // Penutup setiap bagian (section) adalah paragraf kosong tersendiri; tanpa ini ia memakan satu baris penuh
    // dan bisa mendorong isi ke halaman baru.
    const JSZip = require('jszip');
    const zip = await JSZip.loadAsync(bytes);
    const xml = await zip.file('word/document.xml').async('string');
    zip.file('word/document.xml', xml.replace(/<w:p><w:pPr><w:sectPr/g, '<w:p><w:pPr><w:spacing w:before="0" w:after="0" w:line="20" w:lineRule="exact"/><w:rPr><w:sz w:val="2"/></w:rPr><w:sectPr'));
    return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
  }
}

/** Ukuran teks miring bila ditegakkan, dan titik tengahnya. */
function rotatedBox(line) {
  const a = (line.angle * Math.PI) / 180;
  const [c, s] = [Math.cos(a), Math.sin(a)];
  const at = line.chars.map((ch) => ((ch.x0 + ch.x1) / 2) * c + ((ch.y0 + ch.y1) / 2) * s);
  return { along: Math.max(...at) - Math.min(...at) + line.size * 1.1, across: line.size * 1.25, cx: (line.x0 + line.x1) / 2, cy: (line.y0 + line.y1) / 2 };
}

/** Potongan teks menurut urutan baca (kolom demi kolom). */
function readingOrder(segs) {
  const walk = (bands) => bands.flatMap((b) => (b.type === 'cols' ? b.cols.flatMap((c) => walk(c.bands)) : rowsOf(b.items).flatMap((r) => r.segs)));
  return walk(bandsOf(segs));
}

/** Konversi PDF ke dokumen Word yang bisa diedit (`editable`) atau dengan posisi persis (`layout`). */
async function pdfToWord(payload = {}, onProgress) {
  try {
    const mode = payload.mode || 'editable';
    checkMode(mode, ['editable', 'layout'], 'Mode Word');
    const precise = mode === 'layout';
    // Word menolak halaman di atas 22 inci; halaman yang lebih besar diperkecil sebanding.
    const doc = await analyzeDocument(payload, onProgress, { maxSide: 1584, running: !precise, keepText: precise, noTables: precise });
    if (doc.pages.some((p) => p.k < 1)) doc.warnings.push('Halaman yang lebih besar dari 22 inci diperkecil karena itu batas ukuran kertas Word.');
    if (!precise && doc.pages.some((p) => p.rotated.some((l) => !l.used))) doc.warnings.push('Teks miring atau tegak ditulis mendatar di akhir halamannya. Pakai mode Tata Letak Presisi bila arahnya harus sama.');
    const writer = new WordWriter(doc);
    const bytes = await writer.pack(precise ? writer.layout() : writer.editable());
    return finish(doc, bytes, payload, '.docx', { mode });
  } catch (err) {
    return officeFailure(err, 'Gagal mengonversi PDF ke Word (.docx).');
  }
}

/** Pesan teknis berbahasa Inggris tidak pernah sampai ke pengguna. */
function officeFailure(err, fallback) {
  const known = err?.name === 'PdfOpenError' || core.isOutOfMemory(err) || /tidak|belum|pilih|masukkan|gagal|halaman|penuh/i.test(err?.message || '');
  if (!known) core.reportError('pdf-to-office-engine', err);
  return known ? core.failure(err, fallback) : { ok: false, error: `${fallback} File mungkin rusak atau memakai fitur yang belum didukung.`, code: 'CONVERT_FAILED' };
}

// ============================================================================
// 7. EXCEL
// ============================================================================
const MONTHS = {
  januari: 1, jan: 1, january: 1, februari: 2, feb: 2, february: 2, maret: 3, mar: 3, march: 3, april: 4, apr: 4, mei: 5, may: 5, juni: 6, jun: 6, june: 6,
  juli: 7, jul: 7, july: 7, agustus: 8, agu: 8, agt: 8, ags: 8, aug: 8, august: 8, september: 9, sep: 9, sept: 9, oktober: 10, okt: 10, oct: 10, october: 10,
  november: 11, nov: 11, nopember: 11, desember: 12, des: 12, dec: 12, december: 12,
};
const CURRENCY = /^(rp\.?|idr|usd|us\$|sgd|s\$|eur|\$|€|£|¥)\s*/i;

/** Buang tanda mata uang, kurung, persen; sisakan badan angkanya. null bila jelas bukan angka. */
function splitNumber(raw) {
  let t = String(raw).replace(/ /g, ' ').replace(/[−–]/g, '-').trim();
  let negative = false;
  let currency = '';
  let percent = false;
  if (/^\(.*\)$/.test(t)) {
    negative = true;
    t = t.slice(1, -1).trim();
  }
  const sign = (s) => {
    if (/^[-+]/.test(s)) {
      if (s[0] === '-') negative = !negative;
      return s.slice(1).trim();
    }
    return s;
  };
  t = sign(t);
  const c = CURRENCY.exec(t);
  if (c) {
    currency = c[1];
    t = sign(t.slice(c[0].length).trim());
    t = t.replace(/,-{1,2}$/, '');
  }
  if (/%$/.test(t)) {
    percent = true;
    t = t.slice(0, -1).trim();
  }
  if (/^\d[\d.,]*-$/.test(t)) {
    negative = !negative;
    t = t.slice(0, -1);
  }
  if (!/^\d[\d.,]*$/.test(t) || /[.,]$/.test(t)) return null;
  return { body: t, negative, currency, percent };
}

const ID_FULL = /^[1-9]\d{0,2}(\.\d{3})+(,\d+)?$/;
const EN_FULL = /^[1-9]\d{0,2}(,\d{3})+(\.\d+)?$/;
const ID_DEC = /^\d+,\d+$/;
const EN_DEC = /^\d+\.\d+$/;
/** "1.500" dan "1,500": seribu lima ratus atau satu setengah, tergantung dokumennya. */
const UNSURE = /^[1-9]\d{0,2}([.,])\d{3}$/;

const NUMBERING = /^\d{1,3}(\.\d{1,3})*\.?$/;
const CLOCK = /^(?:[01]?\d|2[0-4])\.[0-5]\d$/;
const CLOCK_HEAD = /^(jam|waktu|pukul|time|mulai|selesai|start|end|berangkat|tiba)(?!\p{L})[^(]*$/iu;
const CODE_HEAD = /^(?:(?:no|nomor|kode|code)(?!\p{L}|\W*of\b)\D*|akun|bab|pasal)$/iu;
/** Judul yang juga dipakai di atas jumlah: "No" di samping "Yes", "Versi KPU", "Revisi" anggaran. */
const LOOSE_CODE_HEAD = /^(no\.?|versi|version|revisi|revision)(?!\p{L})\D*$/iu;
const COUNT_HEAD = /^no\.?\s+\p{L}+s$|(?<!\p{L})(nilai|jumlah|harga|total|biaya|anggaran|realisasi|pagu|saldo|value|amount|price)(?!\p{L})/iu;
const RUPIAH = /(?<!\p{L})(rp|idr|rupiah)(?!\p{L})/iu;
const FOREIGN = /(?<!\p{L})(usd|sgd|eur|gbp|aud|jpy|cny|myr|dolar|dollar)(?!\p{L})|[$€£¥]/iu;
const PERCENT_HEAD = /(?<!\d\s*)%/;
const DECIMAL_HEAD = /(?<!\p{L})(lintang|bujur|latitude|longitude|koordinat|ipk|gpa|rasio|ratio|koefisien|coefficient|faktor|factor)(?!\p{L})/iu;
/** Uang rupiah tidak pernah ditulis bertiga desimal. "Nilai", "Debit", dan "Jumlah" bisa berarti ukuran, jadi tidak termasuk. */
const PRICE_HEAD = /(?<!\p{L})(harga|biaya|upah|tarif|gaji|honor|honorarium|tagihan|iuran|denda|angsuran|cicilan|nominal|saldo)(?!\p{L})/iu;
const MONEY_HEAD = /(?<!\p{L})(price|cost|fee|amount|salary|wage|budget|balance|revenue|income|expenses?|invoice|payment|paid|subtotal|profit)(?!\p{L})/iu;
/** Angka yang diperkecil ("Rp miliar", "dalam ribuan") dan harga per satuan boleh bertiga desimal. */
const SCALED = /(?<!\p{L})(ribu|ribuan|juta|jutaan|mil[iy]ar|mil[iy]aran|tril[iy]?un|rb|jt|thousands?|millions?|billions?|trillions?)(?!\p{L})|(?<!\d)000(?!\d)/iu;
const SCALED_PAGE = /(?<!\p{L})(dalam|in)\s+(ribu|ribuan|juta|jutaan|mil[iy]ar|mil[iy]aran|tril[iy]?un|thousands|millions|billions)(?!\p{L})/iu;
const PER_UNIT = /\/\s*\p{L}|(?<!\p{L})per(?!\p{L})/iu;
const MEASURE = /(?<!\p{L})(kg|gram|mg|ton|tonase|kuintal|kwh|hektar|km|meter|cm|mm|m[23²³]|liter|ltr|ml|volume|vol|berat|bobot|luas|panjang|lebar|tinggi|tebal|jarak|debit|kadar|suhu|weight|area|length|height|width|distance|depth|flow)(?!\p{L})|[([]\s*(g|gr|m|l|ha|t)\s*[)\]]/iu;
const INDONESIAN = /(?<!\p{L})(dan|yang|di|ke|dari|untuk|dengan|pada|ini|tidak|atau|jumlah|nama|tanggal|nomor|uraian|harga|barang|berat|satuan|keterangan|nilai|tahun|bulan|jenis|alamat|jalan|biaya|hasil|luas|kadar|banyak|kegiatan|pekerjaan|peserta)(?!\p{L})/giu;
const ENGLISH = /(?<!\p{L})(the|and|of|for|with|from|is|are|by|this|date|name|number|description|code|section|units?|count|price|amount|weight|quantity|qty|year|month|address|rate|share|height|cost|paid|invoice|value|average|actual|credit|balance|output|growth|sheet|page|report)(?!\p{L})/giu;

const newProof = () => ({ thousands: { '.': 0, ',': 0 }, decimal: { '.': 0, ',': 0 }, unsure: { '.': 0, ',': 0 } });
/**
 * `all` = bukti semua angkanya, `real` = tanpa nomor, kode, dan jam. order 0 = teks di luar tabel.
 * small/large = bilangan bulat tanpa pemisah di bawah seribu dan mulai seribu; three = desimal yang pasti bertiga angka ("0,750");
 * heading = arti pemisahnya menurut judul kolom; clock = kolom jam, clockish = semua isinya berbentuk jam ("13.15") tetapi judulnya tidak mengatakan apa-apa.
 */
const newColumn = (order = 0) => ({ order, heads: [], texts: [], all: newProof(), real: newProof(), three: { '.': 0, ',': 0 }, heading: {}, small: 0, large: 0, code: false, clock: false, clockish: false, locale: '' });

/** Arti "1.500" menurut tulisan di dekatnya: harga rupiah tidak pernah bertiga desimal, dan "$1,500" selalu seribu lima ratus. */
function meaningNear(sep, texts, { scaled = false, round = false } = {}) {
  const has = (re) => texts.some((t) => re.test(t));
  const money = has(RUPIAH) || has(PRICE_HEAD) || has(FOREIGN);
  if (has(PERCENT_HEAD) || has(DECIMAL_HEAD)) return money ? 'unsure' : 'decimal';
  if (scaled || has(SCALED)) return 'unsure';
  if (has(FOREIGN)) return sep === ',' && !has(PER_UNIT) ? 'thousands' : 'unsure';
  // "Amount 750.000" di faktur berbahasa Inggris: uang yang semuanya bulat berarti ribuan, bukan tiga desimal.
  return money || (has(MONEY_HEAD) && !has(MEASURE) && (sep === ',' || (round && !has(PER_UNIT)))) ? 'thousands' : 'unsure';
}

/** Bahasa tulisannya: 'id', 'en', atau '' bila tidak jelas. */
function languageOf(texts) {
  const count = (re) => texts.reduce((n, t) => n + (t.match(re)?.length || 0), 0);
  const [id, en] = [count(INDONESIAN), count(ENGLISH)];
  return en > 1.5 * id ? 'en' : id && id >= en ? 'id' : '';
}

/**
 * Semua tulisan, baris demi baris: [[{ text, n, col, under }]]. n = angkanya bila berupa angka, under = kolom yang dijudulinya.
 * Baris-baris bertabulasi yang jumlah potongannya sama adalah tabel tanpa garis: potongan ke-i-nya sekolom.
 */
function textRows(blocks) {
  let shared = [];
  const entry = (text, col, under) => ({ text, n: splitNumber(text), kind: 'unsure', col, under });
  return blocks.flatMap((b) => {
    if (b.type === 'cols') return b.cols.flatMap((c) => textRows(c.blocks));
    if (b.type === 'p') {
      const texts = plainText(b.runs).split('\t').map((t) => t.trim()).filter(Boolean);
      if (texts.length < 2 || shared.length !== texts.length) shared = texts.map((_, i) => newColumn(texts.length > 1 ? i + 1 : 0));
      const heading = texts.length > 1 && !texts.some((t) => splitNumber(t));
      b.entries = texts.map((t, i) => entry(t, shared[i], heading ? [shared[i]] : []));
      return [b.entries];
    }
    shared = [];
    if (b.type !== 'table') return [];
    const cols = b.xs.slice(1).map((_, i) => newColumn(i + 1));
    const rows = b.ys.slice(1).map(() => []);
    for (const c of b.cells) {
      const text = cellText(c.blocks).trim();
      // Tulisan yang melintasi seluruh tabel adalah judul tabelnya, bukan judul kolom.
      const heading = c.r < 3 && (c.cs === 1 || c.cs < cols.length);
      c.entry = entry(text, cols[c.c], heading ? cols.slice(c.c, c.c + c.cs) : []);
      if (text) rows[c.r].push(c.entry);
    }
    return rows;
  });
}

/**
 * Format angka sebuah dokumen beserta buktinya, untuk seluruh dokumen dan untuk setiap kolom tabel. Titik di "1.234.567"
 * pasti pemisah ribuan dan di "0.75" pasti desimal; "1.500" sendirian tidak membuktikan apa pun. Nomor di depan uraian,
 * kode, versi, dan jam ("1.1", "08.30") juga bukan bukti.
 */
function readFormat(rows) {
  const currency = { id: 0, en: 0 };
  const entries = rows.flat();
  const language = languageOf(entries.map((e) => e.text));
  const scaled = entries.some((e) => SCALED_PAGE.test(e.text));
  // Judul kolom dikumpulkan dulu: semua tulisan di atas angka pertamanya. Tahun dan nomor kolom masih bagian judul.
  for (const { text, n, col, under } of entries) {
    if (!n) under.forEach((c) => !c.texts.length && c.heads.push(text));
    else if (col.texts.length || !(/^(19|20)\d\d$/.test(text) || Number(n.body) === col.order)) {
      col.texts.push(text);
      if (/^[1-9]\d*$/.test(n.body)) col[n.body.length < 4 ? 'small' : 'large']++;
    }
  }
  const columns = [...new Set(entries.map((e) => e.col))];
  for (const c of columns) {
    const amounts = c.texts.filter((t) => UNSURE.test(splitNumber(t).body)).length;
    const large = c.texts.some((t) => [ID_FULL, EN_FULL].some((re) => re.test(splitNumber(t).body)) && !UNSURE.test(splitNumber(t).body));
    const named = (re) => c.heads.some((h) => re.test(h) && !COUNT_HEAD.test(h));
    c.code = !large && (named(LOOSE_CODE_HEAD) ? !amounts : named(CODE_HEAD));
    const clocks = c.texts.length > 0 && c.texts.every((t) => CLOCK.test(t)) && meaningNear('.', c.heads) === 'unsure';
    c.clock = clocks && (c.heads.some((h) => CLOCK_HEAD.test(h)) || c.texts.some((t) => /^0\d\./.test(t)));
    c.clockish = clocks && language !== 'en' && !c.heads.some((h) => MONEY_HEAD.test(h) || MEASURE.test(h));
    c.round = c.texts.every((t) => !UNSURE.test(splitNumber(t).body) || /0$/.test(splitNumber(t).body));
  }

  const unsure = [];
  for (const row of rows) {
    row.forEach((entry, i) => {
      const { text, n, col } = entry;
      if (!n) return;
      const before = row[i - 1] && !row[i - 1].n ? row[i - 1].text : '';
      if (n.currency) currency[RUPIAH.test(n.currency) ? 'id' : 'en']++;
      const b = n.body;
      let sep = UNSURE.exec(b)?.[1];
      let kind;
      if (sep) {
        // "Rp | 750.000" dan "Harga | 750.000" menjelaskan angkanya sendiri; judul kolom menjelaskan sekolom.
        const own = [n.currency, row.length === 2 || before.replace(CURRENCY, '') === '' ? before : ''];
        entry.kind = n.percent ? 'decimal' : meaningNear(sep, own, { scaled: !FOREIGN.test(n.currency) && (scaled || col.heads.some((h) => SCALED.test(h))) });
        kind = entry.kind;
      } else {
        kind = ID_FULL.test(b) || EN_FULL.test(b) ? 'thousands' : 'decimal';
        sep = ID_FULL.test(b) || EN_DEC.test(b) ? '.' : EN_FULL.test(b) || ID_DEC.test(b) ? ',' : '';
        if (!sep) return;
        if (kind === 'decimal' && /^\d+[.,]\d{3}$/.test(b)) col.three[sep]++;
      }
      const next = row[i + 1];
      const label =
        (col.code && entry.kind !== 'thousands') || col.clock || col.clockish ||
        (CLOCK.test(b) && CLOCK_HEAD.test(before)) ||
        (kind === 'decimal' && NUMBERING.test(text) && row.slice(0, i).every((c) => NUMBERING.test(c.text)) && (next ? !next.n && /\p{L}/u.test(next.text) : !col.order));
      entry.label = Boolean(label);
      if (kind === 'unsure') unsure.push({ col, sep, label });
      for (const tally of label ? [col.all] : [col.all, col.real]) tally[kind][sep]++;
    });
  }
  const total = (pick) => {
    const sum = { '.': 0, ',': 0 };
    for (const c of columns) for (const sep of ['.', ',']) sum[sep] += pick(c, sep);
    return sum;
  };
  const proof = { thousands: total((c, s) => c.real.thousands[s]), decimal: total((c, s) => c.real.decimal[s]), unsure: total((c, s) => c.real.unsure[s]) };
  // Judul kolom menjelaskan angka di bawahnya, kecuali bila angka lain di dokumen membuktikan sebaliknya.
  const shapes = structuredClone(proof);
  for (const { col, sep, label } of unsure) {
    const other = sep === '.' ? ',' : '.';
    let kind = meaningNear(sep, col.heads, { scaled, round: col.round });
    // Harga rupiah "52.000" tetap ribuan walau volumenya ditulis "2.5"; kebiasaan itu umum di dokumen Indonesia.
    const rupiah = sep === '.' && col.heads.some((h) => RUPIAH.test(h) || PRICE_HEAD.test(h));
    const against = (shapes.thousands[other] > 0 || (shapes.decimal[sep] > 0 && !rupiah)) && !shapes.thousands[sep];
    if (kind === 'thousands' && against && !col.small) kind = 'unsure';
    if (kind !== 'unsure') col.heading[sep] = kind;
    // "1.250" yang sekolom dengan "0.750" ikut terbukti desimal.
    if (kind === 'unsure' && col.three[sep] && !col.all.thousands[sep]) kind = 'decimal';
    if (kind === 'unsure') continue;
    for (const tally of label ? [col.all] : [col.all, col.real, proof]) {
      tally[kind][sep]++;
      tally.unsure[sep]--;
    }
  }
  // "1.500" tidak mendukung format Indonesia bila di tempat lain titik terbukti desimal, atau bila tulisannya berbahasa Inggris.
  const score = (group, point, foreign) =>
    proof.thousands[group] * 4 + proof.decimal[point] * 2 + (language !== foreign && (proof.thousands[group] || !proof.decimal[group]) ? proof.unsure[group] : 0);
  const [id, en] = [score('.', ',', 'en'), score(',', '.', 'id')];
  // Kolom dolar di dokumen Indonesia, atau sebaliknya, dibaca dengan formatnya sendiri.
  const only = (real, group) => real.thousands[group] > 0 && !real.decimal[group] && !real.thousands[group === '.' ? ',' : '.'];
  for (const c of columns) c.locale = only(c.real, '.') ? 'id' : only(c.real, ',') ? 'en' : '';
  const measured = (c) => c.heads.some((h) => MEASURE.test(h));
  return {
    proof,
    language,
    // "Luas (ha) 17,056" di samping "Selisih 189.000": komanya pada ukuran dan titiknya pada jumlah, jadi penulisannya Indonesia.
    paired: proof.unsure['.'] > 0 && proof.unsure[','] > 0 && columns.every((c) => (!c.real.unsure[','] || measured(c)) && (!c.real.unsure['.'] || !measured(c))),
    locale: en > id || (en === id && currency.en > currency.id) ? 'en' : 'id',
    mixed: proof.thousands['.'] + proof.decimal[','] > 0 && proof.thousands[','] + proof.decimal['.'] > 0,
  };
}

/**
 * Arti pemisah di "1.500" atau "1,500": 'thousands', 'decimal', atau null bila tidak bisa dipastikan. Penentunya angka itu
 * sendiri, lalu kolomnya, lalu dokumennya. Salah menebak berarti meleset seribu kali, jadi yang tidak terbukti tidak ditebak.
 */
function readingOf(sep, { kind, col }, { proof, language, paired }) {
  if (kind !== 'unsure') return kind;
  const other = sep === '.' ? ',' : '.';
  const { all } = col;
  if (all.thousands[sep] || all.decimal[sep]) {
    if (all.thousands[sep] && all.decimal[sep]) return null;
    if (all.thousands[sep] || col.heading[sep]) return col.heading[sep] || 'thousands';
    // "13.5" dan "250.000" di kolom yang sama: titiknya dipakai untuk dua arti, kecuali bila komanya pasti ribuan.
    return col.three[sep] || sep === ',' || proof.thousands[other] ? 'decimal' : null;
  }
  if (all.decimal[other] || all.thousands[other]) return all.decimal[other] && all.thousands[other] ? null : all.decimal[other] ? 'thousands' : 'decimal';
  if (col.large) return null; // kolomnya menulis ribuan tanpa pemisah

  const { thousands, decimal, unsure } = proof;
  if (thousands['.'] && thousands[',']) return null;
  const measure = col.heads.some((h) => MEASURE.test(h));
  if (thousands[sep]) return decimal[sep] && (sep === ',' || measure) ? null : 'thousands';
  if (sep === '.') {
    if (thousands[',']) return 'decimal';
    if (decimal['.']) return !decimal[','] && language === 'en' && (unsure[','] || measure) ? 'decimal' : null;
    if (decimal[',']) return 'thousands';
    if (language === 'en') return unsure[','] ? 'decimal' : null;
    return !unsure[','] || paired ? 'thousands' : null; // tanpa petunjuk lain, penulisan Indonesia didahulukan
  }
  if (thousands['.'] || decimal[',']) {
    if (decimal['.'] && !thousands['.']) return null;
    return col.small && !measure ? null : 'decimal';
  }
  if (decimal['.']) return language === 'en' || !unsure['.'] ? 'thousands' : null;
  if (language === 'en') return 'thousands';
  if (paired) return 'decimal';
  return col.small && language !== 'id' && !measure ? 'thousands' : null;
}

/**
 * Urutan tanggal "03/04/2026": true = bulan dulu, false = hari dulu, null = tidak bisa dipastikan (dibiarkan teks).
 * Dokumen berformat Indonesia selalu hari dulu.
 */
function detectMonthFirst(texts, locale, chosen) {
  let dmy = 0;
  let mdy = 0;
  for (const t of texts) {
    const m = /^(\d{1,2})[/-](\d{1,2})[/-]\d{4}$/.exec(String(t).trim());
    if (!m) continue;
    if (Number(m[1]) > 12) dmy++;
    if (Number(m[2]) > 12) mdy++;
  }
  if (dmy && mdy) return null;
  if (locale !== 'en' || dmy) return false;
  return mdy > 0 || chosen ? true : null;
}

function parseDate(text, monthFirst) {
  const t = text.trim();
  const make = (y, m, d, fmt) => {
    if (y < 1900 || y > 9999 || m < 1 || m > 12) return null;
    const date = new Date(Date.UTC(y, m - 1, d));
    return date.getUTCMonth() === m - 1 && date.getUTCDate() === d ? { value: date, numFmt: fmt } : null;
  };
  let m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(t);
  if (m) return make(+m[1], +m[2], +m[3], 'yyyy-mm-dd');
  m = /^(\d{1,2})([/-])(\d{1,2})\2(\d{4})$/.exec(t);
  if (m && monthFirst === null && +m[1] <= 12 && +m[3] <= 12) return null;
  if (m) return (monthFirst === null ? +m[3] > 12 : monthFirst) ? make(+m[4], +m[1], +m[3], `mm${m[2]}dd${m[2]}yyyy`) : make(+m[4], +m[3], +m[1], `dd${m[2]}mm${m[2]}yyyy`);
  m = /^(\d{1,2})[ -]([A-Za-z]{3,9})\.?[ -](\d{4})$/.exec(t);
  if (m && MONTHS[m[2].toLowerCase()]) return make(+m[3], MONTHS[m[2].toLowerCase()], +m[1], m[2].length > 4 ? 'dd mmmm yyyy' : 'dd mmm yyyy');
  m = /^([A-Za-z]{3,9})\.? (\d{1,2}),? (\d{4})$/.exec(t);
  if (m && MONTHS[m[1].toLowerCase()]) return make(+m[3], MONTHS[m[1].toLowerCase()], +m[2], 'mmm d, yyyy');
  return null;
}

/**
 * Teks sel → { value, numFmt }. Yang bukan nilai hitung tetap teks: nol di depan, nomor identitas di atas 15 angka
 * (Excel hanya menyimpan 15 angka penting), nomor telepon, dan angka yang tidak cocok dengan format dokumennya.
 * `unclear` = angka yang arti pemisahnya tidak bisa dipastikan, `unfit` = angka yang tidak cocok dengan format dokumennya.
 * rules.seen kosong bila formatnya dipilih pengguna.
 */
function parseCell(text, rules, entry = { kind: 'unsure', col: newColumn() }) {
  const raw = String(text);
  const t = raw.trim();
  const asText = { value: raw, numFmt: /^[\d+(=@-]/.test(t) ? '@' : undefined };
  if (!t || rules.locale === 'text' || /\n/.test(t)) return asText;
  const date = parseDate(t, rules.monthFirst);
  if (date) return date;
  if (/^\+\d/.test(t)) return asText;
  const n = splitNumber(t);
  if (!n) return asText;
  const b = n.body;
  const digits = b.replace(/\D/g, '');
  if (digits.length > 15 || (/^0\d/.test(b) && !n.currency)) return asText;
  const id = ((rules.seen && entry.col.locale) || rules.locale) === 'id';
  if (rules.seen && ((entry.col.code && entry.kind !== 'thousands') || entry.col.clock) && b !== digits) return asText;
  const sep = rules.seen && UNSURE.exec(b)?.[1];
  let plain;
  let grouped = false;
  if (/^\d+$/.test(b)) plain = b;
  else if (sep) {
    const reading = readingOf(sep, entry, rules.seen);
    if (!reading) return { ...asText, unclear: true };
    grouped = reading === 'thousands';
    plain = b.replace(sep, grouped ? '' : '.');
  }
  else if ((id ? ID_FULL : EN_FULL).test(b)) {
    grouped = true;
    plain = id ? b.replace(/\./g, '').replace(',', '.') : b.replace(/,/g, '');
  } else if ((id ? ID_DEC : EN_DEC).test(b)) plain = b.replace(',', '.');
  // "2.5" di samping "52.000" tetap dua setengah: tidak ada arti lain, asal bukan nomor uraian atau jam.
  else if (rules.seen && entry.label === false && (id ? EN_DEC : ID_DEC).test(b)) plain = b.replace(',', '.');
  else return { ...asText, unfit: [ID_FULL, EN_FULL, ID_DEC, EN_DEC].some((re) => re.test(b)) };
  const decimals = (plain.split('.')[1] || '').length;
  // Persen digeser lewat eksponen supaya 12,3% menjadi 0.123 tepat, bukan 0.12300000000000001.
  const value = Number(`${n.negative ? '-' : ''}${plain}${n.percent ? 'e-2' : ''}`);
  if (!Number.isFinite(value)) return asText;
  let numFmt = `${grouped || (n.currency && digits.length > 3) ? '#,##0' : '0'}${decimals ? `.${'0'.repeat(decimals)}` : ''}`;
  if (n.percent) numFmt += '%';
  if (n.currency) {
    const unit = `"${n.currency.replace(/"/g, '')}${/[a-z.]$/i.test(n.currency) ? ' ' : ''}"`;
    numFmt = `${unit}${numFmt};-${unit}${numFmt}`;
  } else if (/^\(.*\)$/.test(t)) numFmt = `${numFmt};(${numFmt})`;
  // Tanpa format, Excel menampilkan bilangan bulat di atas 11 angka sebagai 1,37E+12.
  return { value, numFmt: numFmt === '0' && digits.length < 12 ? undefined : numFmt };
}

/** Isi sel sebagai teks: baris yang terbungkus disambung, paragraf berbeda dipisah baris baru. */
function cellText(blocks) {
  const out = [];
  eachParagraph(blocks, (p) => out.push((p.list ? `${p.marker.text} ` : '') + plainText(p.runs).trim().replace(/\s*\t\s*/g, ' ')));
  return out.join('\n');
}

function leadRun(blocks) {
  let best = null;
  eachParagraph(blocks, (p) => p.runs.forEach((r) => { if (r.s && (!best || r.text.length > best.text.length)) best = r; }));
  return best;
}

class ExcelWriter {
  constructor(doc, numbers) {
    const ExcelJS = require('exceljs');
    this.doc = doc;
    this.book = new ExcelJS.Workbook();
    this.book.creator = 'PDF Studio Pro';
    this.book.created = new Date();
    this.names = new Set();
    this.rows = 0;
    this.numbers = 0;
    this.unclear = [];
    this.unfit = 0;
    const rows = doc.pages.flatMap((pg) => textRows(pg.blocks));
    const seen = readFormat(rows);
    const auto = numbers === 'auto';
    const locale = auto ? seen.locale : numbers;
    this.rules = { locale, monthFirst: detectMonthFirst(rows.flat().map((c) => c.text), locale, numbers === 'en'), seen: auto ? seen : null };
    this.mixed = auto && seen.mixed;
  }

  sheet(title) {
    let name = cleanText(title).replace(/[[\]*?:/\\]/g, ' ').slice(0, 31).trim() || 'Lembar';
    for (let n = 2; this.names.has(name.toLowerCase()); n++) name = `${title.slice(0, 26)} (${n})`;
    this.names.add(name.toLowerCase());
    return { ws: this.book.addWorksheet(name), row: 1, widths: [], grid: null, alone: [] };
  }

  put(cell, text, run, align, entry) {
    const parsed = parseCell(text, this.rules, entry);
    cell.value = typeof parsed.value === 'string' ? cleanText(parsed.value).slice(0, 32767) : parsed.value;
    if (parsed.numFmt) cell.numFmt = parsed.numFmt;
    if (typeof parsed.value === 'number') this.numbers++;
    if (parsed.unclear) this.unclear.push(text.trim());
    if (parsed.unfit) this.unfit++;
    if (run) {
      cell.font = {
        name: run.s.font,
        size: clamp(run.s.size, 6, 72),
        ...(run.s.bold && { bold: true }),
        ...(run.s.italic && { italic: true }),
        ...(run.u && { underline: true }),
        ...(run.s.color !== '000000' && { color: { argb: `FF${run.s.color}` } }),
      };
    }
    cell.alignment = { vertical: 'middle', ...(align && { horizontal: align }), ...(/\n/.test(text) && { wrapText: true }) };
  }

  table(sh, t) {
    const { ws } = sh;
    const top = sh.row;
    const line = (b) => (b ? { style: b.w > 1.8 ? 'thick' : b.w > 1.1 ? 'medium' : 'thin', color: { argb: `FF${b.color}` } } : undefined);
    for (const c of t.cells) {
      const cell = ws.getCell(top + c.r, c.c + 1);
      const text = cellText(c.blocks);
      const p = c.blocks.find((b) => b.type === 'p');
      const align = p && p.align !== 'justify' ? p.align : undefined;
      if (text) this.put(cell, text, leadRun(c.blocks), align === 'left' && !t.ruled ? undefined : align, c.entry);
      if (text && p && (p.nLines > 1 || /\n/.test(text))) cell.alignment = { ...cell.alignment, wrapText: true };
      if (c.valign === 'top' && c.rs > 1) cell.alignment = { ...cell.alignment, vertical: 'top' };
      const border = Object.fromEntries(Object.entries(c.border).map(([k, b]) => [k, line(b)]).filter(([, b]) => b));
      for (let r = 0; r < c.rs; r++) {
        for (let q = 0; q < c.cs; q++) {
          const part = ws.getCell(top + c.r + r, c.c + 1 + q);
          if (Object.keys(border).length) part.border = border;
          if (c.fill) part.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: `FF${c.fill}` } };
        }
      }
      if (c.rs > 1 || c.cs > 1) ws.mergeCells(top + c.r, c.c + 1, top + c.r + c.rs - 1, c.c + c.cs);
      if (c.cs === 1) this.widen(sh, c.c, t.xs[c.c + 1] - t.xs[c.c], text, c.blocks);
    }
    t.ys.slice(1).forEach((y, r) => {
      // Tinggi yang hanya berasal dari teks terbungkus tidak ditulis: Excel menghitungnya sendiri dengan font yang terpasang.
      const need = t.cells.filter((c) => c.r === r && c.rs === 1 && c.cs === 1).map((c) => c.blocks.reduce((n, p) => n + (p.type === 'p' && (p.nLines > 1 || c.blocks.length > 1) ? p.nLines * p.size * 1.3 : 0), 0));
      const h = y - t.ys[r];
      if (h > 18 && h > Math.max(0, ...need) * 1.25) ws.getRow(top + r).height = Math.min(400, h);
    });
    // Kolom yang hanya dilintasi sel gabungan juga memakai lebar aslinya.
    t.xs.slice(1).forEach((x, i) => { if (!sh.widths[i]) this.widen(sh, i, x - t.xs[i], '', []); });
    sh.grid = t;
    sh.row += t.ys.length - 1;
    this.rows += t.ys.length - 1;
  }

  /** Lebar kolom asli, tetapi cukup untuk isinya: angka yang terpotong tampil sebagai "####". */
  widen(sh, col, pt, text, blocks) {
    const wraps = blocks.some((b) => b.type === 'p' && b.nLines > 1);
    const need = wraps ? 0 : Math.max(0, ...String(text).split('\n').map((s) => s.length)) + 2;
    sh.widths[col] = Math.max(sh.widths[col] || 0, clamp(pt / 5.4, 2, 90), Math.min(60, need));
  }

  paragraph(sh, p) {
    const { ws } = sh;
    const row = sh.row++;
    this.rows++;
    const groups = [[]];
    for (const r of p.runs) {
      if (r.tab) groups.push([]);
      else if (r.text) groups[groups.length - 1].push(r);
    }
    if (p.list) groups[0].unshift({ ...runOf(`${p.marker.text} `, p.marker.style) });
    const xs = [p.first, ...p.tabs.map((t) => t.x)];
    const used = new Set();
    groups.forEach((runs, i) => {
      const text = plainText(runs).trim();
      if (!text) return;
      let col = i;
      // Baris jumlah di bawah tabel menempati kolom tabel itu, bukan kolom pertama yang kosong.
      if (sh.grid && groups.length > 1) {
        const g = sh.grid.xs;
        const x = p.tabs[i - 1]?.align === 'right' ? xs[i] - 2 : xs[i] + 2;
        const at = g.findIndex((v, n) => x >= v - 3 && x < (g[n + 1] ?? -1));
        if (at >= 0) col = at;
      }
      while (used.has(col)) col++;
      used.add(col);
      const cell = ws.getCell(row, col + 1);
      const main = runs.reduce((a, b) => (b.text.length > a.text.length ? b : a));
      this.put(cell, text, main, i > 0 && NUMERICISH.test(text) ? 'right' : undefined, p.entries.find((e) => e.text === text));
      // Teks meluber ke kolom sebelah; angka dan tanggal tidak, jadi tempatnya harus cukup (kolom bawaan Excel sekitar 45 poin).
      const pt = typeof cell.value === 'string' ? 0 : text.length * main.s.size * 0.65;
      if (groups.length > 1) {
        if (pt > 45 || !sh.grid) this.widen(sh, col, pt, text, []);
      } else if (pt) sh.alone.push({ cell, pt: p.x1 - p.x0 });
    });
  }

  blocks(sh, list) {
    for (const b of list) {
      if (b.type === 'table') {
        if (sh.row > 1 && sh.grid) sh.row++;
        this.table(sh, b);
      } else if (b.type === 'p') {
        this.paragraph(sh, b);
      } else if (b.type === 'cols') b.cols.forEach((c) => this.blocks(sh, c.blocks));
    }
  }

  close(sh) {
    sh.widths.forEach((w, i) => { if (w) sh.ws.getColumn(i + 1).width = Math.round(w * 10) / 10; });
    // Angka yang sendirian di barisnya memakai sel kosong di kanannya bila tidak muat, supaya kolom tabel tidak ikut melebar.
    for (const { cell, pt } of sh.alone) {
      let last = cell.col;
      for (let room = 0; (room += (sh.widths[last - 1] || 8.43) * 5.25) < pt + 3; ) last++;
      if (last === cell.col) continue;
      sh.ws.mergeCells(cell.row, cell.col, cell.row, last);
      cell.alignment = { ...cell.alignment, horizontal: 'left' };
    }
  }

  async build(sheetMode) {
    const { doc } = this;
    if (sheetMode === 'page') {
      for (const pg of doc.pages) {
        const sh = this.sheet(`Halaman ${pg.number}`);
        this.blocks(sh, pg.blocks);
        this.close(sh);
      }
    } else if (sheetMode === 'single') {
      const sh = this.sheet('Semua Halaman');
      doc.pages.forEach((pg, i) => {
        if (i > 0) sh.row++;
        sh.grid = null;
        this.blocks(sh, pg.blocks);
      });
      this.close(sh);
    } else {
      for (const pg of doc.pages) {
        doc.tablesOf(pg.blocks).forEach((t, i) => {
          const sh = this.sheet(`Hal ${pg.number} Tabel ${i + 1}`);
          this.table(sh, t);
          this.close(sh);
        });
      }
      if (!this.names.size) throw new Error('Tidak ada tabel yang ditemukan di halaman yang dipilih. Pakai pilihan satu lembar per halaman agar semua teks ikut.');
    }
    return Buffer.from(await this.book.xlsx.writeBuffer());
  }
}

/** Konversi PDF ke Excel: tabel dengan sel gabungan dan bingkai, angka sebagai angka sungguhan. */
async function pdfToExcel(payload = {}, onProgress) {
  try {
    const sheetMode = payload.sheetMode || 'page';
    const numbers = payload.numbers || 'auto';
    checkMode(sheetMode, ['page', 'table', 'single'], 'Susunan lembar');
    checkMode(numbers, ['auto', 'id', 'en', 'text'], 'Format angka');
    const doc = await analyzeDocument(payload, onProgress, { eager: true, keepText: true, noImages: true });
    const writer = new ExcelWriter(doc, numbers);
    const bytes = await writer.build(sheetMode);
    doc.stats.numbers = writer.numbers;
    if (doc.stats.images) doc.warnings.push('Gambar tidak dibawa ke Excel; hanya teks dan tabel.');
    if (writer.mixed) doc.warnings.push(`Dokumen ini mencampur format angka Indonesia dan Inggris. Angka dibaca dengan format ${writer.rules.locale === 'id' ? 'Indonesia (1.234,56)' : 'Inggris (1,234.56)'}${writer.unfit ? '; yang tidak cocok dibiarkan sebagai teks' : ''}. Periksa kembali hasilnya.`);
    if (writer.unclear.length) doc.warnings.push(`${writer.unclear.length} angka seperti "${writer.unclear[0]}" dibiarkan sebagai teks karena format angka dokumen ini tidak jelas. Pilih penulisan angka Indonesia atau Inggris, lalu ekspor lagi.`);
    if (sheetMode === 'table') {
      const loose = doc.pages.some((pg) => pg.blocks.some((b) => b.type !== 'table' && b.type !== 'hr' && b.type !== 'figs'));
      if (loose) doc.warnings.push('Hanya tabel yang dibawa; teks di luar tabel tidak disertakan.');
    }
    return finish(doc, bytes, payload, '.xlsx', { sheetMode, totalRows: writer.rows, sheetCount: writer.names.size, numberFormat: writer.rules.locale });
  } catch (err) {
    return officeFailure(err, 'Gagal mengonversi PDF ke Excel (.xlsx).');
  }
}

// ============================================================================
// 8. POWERPOINT
// ============================================================================
const PPT_NUMBER = { decimal: 'arabic', lowerLetter: 'alphaLc', upperLetter: 'alphaUc', lowerRoman: 'romanLc', upperRoman: 'romanUc' };
const PPT_SHAPE = { '%.': 'Period', '%)': 'ParenR', '(%)': 'ParenBoth' };
const flat = (blocks) => blocks.flatMap((b) => (b.type === 'cols' ? b.cols.flatMap((c) => flat(c.blocks)) : [b]));
const dataUri = (img) => `data:${img.mime};base64,${img.data.toString('base64')}`;

class SlideWriter {
  constructor(doc) {
    const PptxGenJS = require('pptxgenjs');
    this.doc = doc;
    this.file = new PptxGenJS();
    this.file.author = 'PDF Studio Pro';
    this.file.title = doc.title;
    const first = doc.pages[0];
    this.width = Math.max(72, first.width);
    this.height = Math.max(72, first.height);
    this.file.defineLayout({ name: 'PDF_EXACT', width: this.width / 72, height: this.height / 72 });
    this.file.layout = 'PDF_EXACT';
    this.slides = new Map(doc.pages.map((pg, i) => [`#hal-${pg.number}`, i + 1]));
    this.resized = 0;
  }

  /** Semua slide dalam satu berkas berukuran sama; halaman yang lain diperkecil/diperbesar utuh dan ditengahkan. */
  place(pg) {
    const f = Math.min(this.width / pg.width, this.height / pg.height);
    if (Math.abs(pg.width - this.width) > 1 || Math.abs(pg.height - this.height) > 1) this.resized++;
    return { f, dx: (this.width - pg.width * f) / 2, dy: (this.height - pg.height * f) / 2 };
  }

  box(T, b) {
    return { x: (T.dx + b.x0 * T.f) / 72, y: (T.dy + b.y0 * T.f) / 72, w: Math.max(0.01, ((b.x1 - b.x0) * T.f) / 72), h: Math.max(0.01, ((b.y1 - b.y0) * T.f) / 72) };
  }

  runOptions(r, f) {
    const options = {
      fontFace: r.s.font,
      fontSize: Math.max(1, Math.round((r.script ? r.s.size / 0.65 : r.s.size) * f * 10) / 10),
      color: r.s.color,
      bold: r.s.bold,
      italic: r.s.italic,
      ...(r.u && !r.link && { underline: { style: 'sng' } }),
      ...(r.st && { strike: 'sngStrike' }),
      ...(r.script === 'sup' && { superscript: true }),
      ...(r.script === 'sub' && { subscript: true }),
    };
    if (r.link && !r.link.startsWith('#')) options.hyperlink = { url: r.link };
    else if (r.link && this.slides.has(r.link)) options.hyperlink = { slide: this.slides.get(r.link) };
    return options;
  }

  /** Paragraf-paragraf → daftar run pptxgenjs. */
  text(list, f) {
    const out = [];
    const starts = new Map();
    list.forEach((p, i) => {
      const prev = list[i - 1];
      const gap = prev ? p.base0 - prev.base1 - p.lead : 0;
      const para = {
        align: p.align,
        lineSpacing: Math.max(1, Math.round(p.lead * f * 10) / 10),
        ...(gap > 0.5 && { paraSpaceBefore: Math.round(gap * f * 10) / 10 }),
      };
      if (p.list) {
        const indent = clamp(Math.round((p.left - p.first) * f), 5, 200);
        if (p.list.kind === 'bullet') para.bullet = { characterCode: p.list.text.codePointAt(0).toString(16).toUpperCase().padStart(4, '0'), indent };
        else {
          if (!starts.has(p.list.id)) starts.set(p.list.id, p.list.value);
          para.bullet = { type: 'number', style: `${PPT_NUMBER[p.list.kind]}${PPT_SHAPE[p.list.pattern] || 'Period'}`, numberStartAt: starts.get(p.list.id), indent };
        }
      }
      const runs = p.runs.filter((r) => !r.image && r.text);
      if (!runs.length) return;
      runs.forEach((r, n) => {
        const style = r.s || runs.find((q) => q.s)?.s || { font: 'Arial', size: p.size, color: '000000' };
        out.push({ text: r.text, options: { ...this.runOptions({ ...r, s: style }, f), ...para, ...(n === runs.length - 1 && i < list.length - 1 && { breakLine: true }) } });
      });
    });
    return out;
  }

  textBox(slide, T, list) {
    const box = hullOf(list.map((p) => ({ x0: Math.min(p.x0, p.first), x1: p.x1, y0: p.base0 - ASCENT * p.lead, y1: p.base1 + 0.25 * p.lead })));
    const single = list.length === 1 && list[0].nLines === 1;
    const width = box.x1 - box.x0;
    // Huruf pengganti sedikit lebih lebar dari aslinya tidak boleh membungkus baris.
    const slack = single ? 2 : Math.max(3, width * 0.03);
    const [l, r] = { left: [0, slack], justify: [0, 1], right: [slack, 0], center: [slack / 2, slack / 2] }[list[0].align];
    const runs = this.text(list, T.f);
    if (!runs.length) return;
    slide.addText(runs, { ...this.box(T, { ...box, x0: box.x0 - l, x1: box.x1 + r }), margin: 0, valign: 'top', wrap: !single, fit: 'none' });
  }

  table(slide, T, t) {
    const line = (b) => (b ? { type: 'solid', pt: clamp(Math.round(b.w * T.f * 4) / 4, 0.25, 6), color: b.color } : { type: 'none' });
    const rows = t.ys.slice(1).map((_, r) =>
      t.cells.filter((c) => c.r === r).map((c) => {
        const paras = [];
        eachParagraph(c.blocks, (p) => paras.push(p));
        const runs = this.text(paras, T.f);
        const first = paras[0];
        // PowerPoint melebarkan kolom bila inden sel gabungan melebihi kolom pertamanya.
        const room = (t.xs[c.c + 1] - t.xs[c.c]) * 0.5;
        const inset = first ? Math.max(0, first.first - c.x0) : 0;
        const middle = inset > room && Math.abs((first.x0 + first.x1) / 2 - (c.x0 + c.x1) / 2) < (c.x1 - c.x0) * 0.1;
        if (middle) runs.forEach((r) => { r.options.align = 'center'; });
        const spare = c.y1 - c.y0 - paras.reduce((n, p) => n + p.nLines * p.lead, 0) - 1;
        return {
          text: runs.length ? runs : '',
          options: {
            ...(c.cs > 1 && { colspan: c.cs }),
            ...(c.rs > 1 && { rowspan: c.rs }),
            border: [line(c.border.top), line(c.border.right), line(c.border.bottom), line(c.border.left)],
            ...(c.fill && { fill: { color: c.fill } }),
            align: middle ? 'center' : paras[0]?.align === 'justify' ? 'left' : paras[0]?.align || 'left',
            valign: { center: 'middle', bottom: 'bottom' }[c.valign] || 'top',
            margin: [Math.max(0, c.valign === 'top' && first ? Math.min(first.base0 - ASCENT * first.lead - c.y0, spare) : 0), paras.some((p) => isTight(p, c)) ? 0 : 2, 0, first && first.align === 'left' && !middle ? Math.min(inset, room, paras.some((p) => isTight(p, c)) ? 1 : room) : 2].map((v) => (v * T.f) / 72),
            fontSize: runs.length ? runs[0].options.fontSize : 1,
          },
        };
      })
    );
    const sizes = (list) => list.slice(1).map((v, i) => ((v - list[i]) * T.f) / 72);
    const { x, y, w } = this.box(T, t);
    slide.addTable(rows, { x, y, w, colW: sizes(t.xs), rowH: sizes(t.ys), autoPage: false });
  }

  editable() {
    for (const pg of this.doc.pages) {
      const slide = this.file.addSlide();
      const T = this.place(pg);
      const layers = [
        ...pg.images.map((i) => ({ z: i.z, draw: () => slide.addImage({ data: dataUri(i), ...this.box(T, i), altText: cleanText(i.alt || 'Gambar'), ...(i.link && !i.link.startsWith('#') && { hyperlink: { url: i.link } }) }) })),
        ...pg.shapes.fills.map((f) => ({ z: f.z, draw: () => slide.addShape('rect', { ...this.box(T, f), fill: { color: f.color, transparency: Math.round((1 - f.alpha) * 100) }, line: { type: 'none' } }) })),
        ...pg.shapes.rules.map((r) => ({
          z: r.z,
          draw: () => slide.addShape('line', { ...this.box(T, r.o === 'h' ? { x0: r.a, x1: r.b, y0: r.pos, y1: r.pos } : { x0: r.pos, x1: r.pos, y0: r.a, y1: r.b }), ...(r.o === 'h' ? { h: 0 } : { w: 0 }), line: { color: r.color, width: clamp(r.w * T.f, 0.25, 12) } }),
        })),
      ].sort((a, b) => a.z - b.z);
      layers.forEach((l) => l.draw());
      let group = [];
      const flush = () => {
        if (group.length) this.textBox(slide, T, group);
        group = [];
      };
      for (const b of flat(pg.blocks)) {
        if (b.type === 'table') {
          flush();
          this.table(slide, T, b);
          continue;
        }
        if (b.type !== 'p') continue;
        if (b.tabs.length || b.rotated) {
          flush();
          if (b.tabs.length) this.tabbed(slide, T, b);
          continue;
        }
        const prev = group[group.length - 1];
        // Daftar bertingkat punya inden sendiri; kotak terpisah menjaga posisi dan nomornya.
        const joined = prev && !((prev.list || b.list) && Math.abs(prev.first - b.first) > 3) && b.base0 - prev.base1 < b.lead + b.size * 0.9 && b.base0 > prev.base1 && overlap(prev.x0, prev.x1, b.x0, b.x1) > 0 && Boolean(prev.heading) === Boolean(b.heading) && (prev.align === b.align || (prev.align !== 'center' && b.align !== 'center' && prev.align !== 'right' && b.align !== 'right')) && Math.abs(prev.size - b.size) < 4;
        if (prev && !joined) flush();
        group.push(b);
      }
      flush();
      for (const line of pg.rotated.filter((l) => !l.used)) {
        const { along, across, cx, cy } = rotatedBox(line);
        const runs = toRuns(line.chars, line.size, line.oy).map((r) => ({ text: r.text, options: this.runOptions({ ...r, script: '' }, T.f) }));
        slide.addText(runs, { ...this.box(T, { x0: cx - along / 2, x1: cx + along / 2, y0: cy - across / 2, y1: cy + across / 2 }), margin: 0, valign: 'middle', align: 'center', wrap: false, rotate: ((Math.round(line.angle) % 360) + 360) % 360 });
      }
    }
  }

  /** Baris bertab menjadi kotak teks terpisah: PowerPoint tidak menjaga posisi tab saat font berganti. */
  tabbed(slide, T, p) {
    let cur = [];
    const parts = [];
    for (const r of p.runs) {
      if (r.tab) {
        parts.push(cur);
        cur = [];
      } else cur.push(r);
    }
    parts.push(cur);
    const xs = [p.first, ...p.tabs.map((t) => t.x)];
    parts.forEach((runs, i) => {
      if (!runs.length) return;
      const right = i > 0 && p.tabs[i - 1].align === 'right';
      const wide = right ? p.region.x1 - (xs[i - 1] ?? p.x0) : (xs[i + 1] ?? Math.max(p.x1, xs[i] + 20)) - xs[i];
      const x0 = right ? xs[i] - wide : xs[i];
      this.textBox(slide, T, [{ ...p, runs, tabs: [], align: right ? 'right' : 'left', first: x0, left: x0, x0, x1: x0 + wide, nLines: 1 }]);
    });
  }

  /** Slide bergambar yang persis seperti halamannya; teksnya ada di catatan agar tetap bisa dicari dan disalin. */
  pictures() {
    for (const pg of this.doc.pages) {
      const slide = this.file.addSlide();
      const T = this.place(pg);
      slide.addImage({ data: dataUri(pg.picture), ...this.box(T, { x0: 0, y0: 0, x1: pg.width, y1: pg.height }), altText: `Halaman ${pg.number}` });
      const notes = blocksText(pg.blocks);
      if (notes) slide.addNotes(notes);
    }
  }
}

/** Teks polos sebuah halaman: paragraf per baris, sel tabel dipisah tab. */
function blocksText(blocks) {
  return flat(blocks)
    .map((b) => {
      if (b.type === 'p') return (b.list ? `${b.marker.text} ` : '') + plainText(b.runs);
      if (b.type !== 'table') return '';
      return b.ys.slice(1).map((_, r) => b.cells.filter((c) => c.r === r).map((c) => cellText(c.blocks).replace(/\n/g, ' ')).join('\t')).join('\n');
    })
    .filter(Boolean)
    .join('\n');
}

/** Potret satu halaman: JPEG bila ada foto di dalamnya (PNG foto berukuran megabita), selain itu PNG yang tajam. */
function pagePicture(mupdf, page, pg) {
  const b = page.getBounds();
  const s = Math.min(168 / 72, 2600 / Math.max(b[2] - b[0], b[3] - b[1]));
  const photo = pg.images.some((i) => !i.vector && (i.mime === 'image/jpeg' || i.data.length > 150000));
  const px = core.pagePixmap(mupdf, page, mupdf.Matrix.scale(s, s), mupdf.ColorSpace.DeviceRGB);
  try {
    return photo ? { data: Buffer.from(px.asJPEG(90, false)), mime: 'image/jpeg' } : { data: Buffer.from(px.asPNG()), mime: 'image/png' };
  } finally {
    destroyQuietly(px);
  }
}

/**
 * pptxgenjs mendaftarkan satu slide master per slide padahal hanya satu yang ada; pembaca yang ketat menganggap paket
 * seperti itu rusak. Gambar yang sudah terkompresi disimpan apa adanya agar berkas besar cepat selesai.
 */
async function tidyPackage(raw) {
  const JSZip = require('jszip');
  const zip = await JSZip.loadAsync(raw);
  const name = '[Content_Types].xml';
  const xml = await zip.file(name).async('string');
  zip.file(name, xml.replace(/<Override PartName="\/([^"]+)"[^>]*\/>/g, (tag, part) => (zip.file(part) ? tag : '')));
  for (const media of zip.file(/^ppt\/media\//)) media.options.compression = 'STORE';
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: { level: 6 } });
}

/** Konversi PDF ke PowerPoint: satu slide per halaman dengan ukuran halaman aslinya. */
async function pdfToPptx(payload = {}, onProgress) {
  try {
    const mode = payload.mode || 'editable';
    checkMode(mode, ['editable', 'layout'], 'Mode PowerPoint');
    const pictures = mode === 'layout';
    const doc = await analyzeDocument(payload, onProgress, { maxSide: 4032, keepText: true, ...(pictures && { picture: pagePicture, keepBack: true }) });
    const writer = new SlideWriter(doc);
    if (pictures) writer.pictures();
    else writer.editable();
    if (writer.resized) doc.warnings.push(`${writer.resized} halaman berukuran lain disesuaikan ke ukuran slide, karena satu berkas PowerPoint hanya punya satu ukuran slide.`);
    const bytes = await tidyPackage(await writer.file.write({ outputType: 'nodebuffer', compression: false }));
    return finish(doc, bytes, payload, '.pptx', { mode, slideCount: doc.pages.length });
  } catch (err) {
    return officeFailure(err, 'Gagal mengonversi PDF ke PowerPoint (.pptx).');
  }
}

// ============================================================================
// 9. HTML
// ============================================================================
const css = (n) => Math.round(n * 100) / 100;
const fontStack = (name) => `'${name.replace(/['\\]/g, '')}',${/times|georgia|garamond|cambria|serif|roman|book/i.test(name) ? 'serif' : /courier|consol|mono/i.test(name) ? 'monospace' : 'sans-serif'}`;

class HtmlWriter {
  constructor(doc) {
    this.doc = doc;
    this.known = new Set(doc.pages.map((pg) => `#hal-${pg.number}`));
    const fonts = new Map();
    for (const pg of doc.pages) eachParagraph(pg.blocks, (p) => p.runs.forEach((r) => r.s && fonts.set(r.s.font, (fonts.get(r.s.font) || 0) + r.text.length)));
    this.font = [...fonts].sort((a, b) => b[1] - a[1])[0]?.[0] || 'Arial';
  }

  link(target, html) {
    if (!target || (target.startsWith('#') && !this.known.has(target))) return html;
    return `<a href="${escapeXml(target)}">${html}</a>`;
  }

  image(i) {
    return `<img src="${dataUri(i)}" alt="${escapeXml(i.alt || 'Gambar')}" style="width:${css(i.x1 - i.x0)}pt">`;
  }

  runs(list, p) {
    return list
      .map((r) => {
        if (r.image) return this.link(r.link, this.image(r.image));
        if (r.tab) return '<span class="tab"></span>';
        let html = escapeXml(r.text);
        const style = [];
        if (r.s.font !== this.font) style.push(`font-family:${fontStack(r.s.font)}`);
        if (Math.abs(r.s.size - p.size) > 0.6 && !r.script) style.push(`font-size:${css(r.s.size)}pt`);
        if (r.s.color !== '000000') style.push(`color:#${r.s.color}`);
        if (r.mark) style.push(`background:#${r.mark}`);
        if (style.length) html = `<span style="${style.join(';')}">${html}</span>`;
        if (r.s.bold && !p.heading) html = `<strong>${html}</strong>`;
        if (r.s.italic) html = `<em>${html}</em>`;
        if (r.u && !r.link) html = `<u>${html}</u>`;
        if (r.st) html = `<s>${html}</s>`;
        if (r.script) html = r.script === 'sup' ? `<sup>${html}</sup>` : `<sub>${html}</sub>`;
        return this.link(r.link, html);
      })
      .join('');
  }

  paragraph(p, tag = 'p') {
    const style = [];
    if (p.align !== 'left') style.push(`text-align:${p.align}`);
    if (Math.abs(p.size - this.doc.body) > 0.6) style.push(`font-size:${css(p.size)}pt`);
    if (p.heading && !p.bold) style.push('font-weight:normal');
    if (p.shade) style.push(`background:#${p.shade}`);
    if (tag === 'p' && /left|justify/.test(p.align) && p.first - p.left > 4) style.push(`text-indent:${css(p.first - p.left)}pt`);
    if (tag === 'p' && /left|justify/.test(p.align) && p.left - p.region.x0 > 12) style.push(`margin-left:${css(p.left - p.region.x0)}pt`);
    return `<${tag}${style.length ? ` style="${style.join(';')}"` : ''}>${this.runs(p.runs, p)}</${tag}>`;
  }

  table(t) {
    const line = (b) => (b ? `${css(Math.max(0.75, b.w))}pt solid #${b.color}` : 'none');
    const rows = t.ys.slice(1).map((_, r) => {
      const cells = t.cells.filter((c) => c.r === r).map((c) => {
        const only = c.blocks.length === 1 && c.blocks[0].type === 'p' && !c.blocks[0].list ? c.blocks[0] : null;
        const head = t.ruled && r === 0 && t.ys.length > 2 && t.cells.filter((q) => q.r === 0 && q.blocks.length).every((q) => q.blocks.every((b) => b.type === 'p' && b.bold));
        const tag = head ? 'th' : 'td';
        const style = [`border-top:${line(c.border.top)}`, `border-right:${line(c.border.right)}`, `border-bottom:${line(c.border.bottom)}`, `border-left:${line(c.border.left)}`];
        if (c.fill) style.push(`background:#${c.fill}`);
        if (c.valign && c.valign !== 'top') style.push(`vertical-align:${c.valign === 'center' ? 'middle' : 'bottom'}`);
        if (c.blocks.some((p) => isTight(p, c, 11))) style.push('white-space:nowrap;padding-left:1pt;padding-right:0');
        if (only) style.push(`text-align:${only.align}`);
        if (only && Math.abs(only.size - this.doc.body) > 0.6) style.push(`font-size:${css(only.size)}pt`);
        return `<${tag}${c.cs > 1 ? ` colspan="${c.cs}"` : ''}${c.rs > 1 ? ` rowspan="${c.rs}"` : ''} style="${style.join(';')}">${only ? this.runs(only.runs, { ...only, heading: head }) : this.blocks(c.blocks)}</${tag}>`;
      });
      return `<tr>${cells.join('')}</tr>`;
    });
    const widths = t.xs.slice(1).map((x, i) => `<col style="width:${css(x - t.xs[i])}pt">`);
    return `<table style="width:${css(t.x1 - t.x0)}pt"><colgroup>${widths.join('')}</colgroup><tbody>${rows.join('\n')}</tbody></table>`;
  }

  blocks(list) {
    const out = [];
    for (let i = 0; i < list.length; i++) {
      const b = list[i];
      if (b.type === 'p' && b.list) {
        let j = i;
        while (j + 1 < list.length && list[j + 1].type === 'p' && list[j + 1].list) j++;
        out.push(this.list(list.slice(i, j + 1)));
        i = j;
      } else if (b.type === 'p') out.push(this.paragraph(b, b.heading ? `h${b.heading}` : 'p'));
      else if (b.type === 'table') out.push(this.table(b));
      else if (b.type === 'figs') out.push(`<figure>${b.items.map((i2) => this.link(i2.link, this.image(i2))).join(' ')}</figure>`);
      else if (b.type === 'hr') out.push(`<hr style="border:0;border-top:${css(Math.max(0.75, b.w))}pt solid #${b.color}">`);
      else if (b.type === 'cols') out.push(`<div class="kolom">${b.cols.map((c) => `<div style="flex:${css(c.x1 - c.x0)}">${this.blocks(c.blocks)}</div>`).join('')}</div>`);
    }
    return out.join('\n');
  }

  list(items) {
    const { id, level, kind, start, value } = items[0].list;
    // Browser hanya bisa menulis "1."; penanda lain seperti "(1)", "1)", dan "a)" ditulis apa adanya.
    const own = kind !== 'bullet' && items.some((p) => p.list.level === level && p.marker && !/^[\da-z]+\.$/i.test(p.marker.text.trim()));
    const out = [];
    for (let i = 0; i < items.length; ) {
      const p = items[i++];
      const nested = [];
      while (i < items.length && items[i].list.level > level) nested.push(items[i++]);
      let item = this.paragraph(p, 'li').slice(0, -5);
      if (own && p.marker) item = item.replace('>', `><span style="display:inline-block;min-width:2em">${escapeXml(p.marker.text.trim())}</span>`);
      out.push(`${item}${nested.length ? this.list(nested) : ''}</li>`);
      if (i < items.length && items[i].list.id !== id) return this.listTag(kind, value ?? start, out, own) + this.list(items.slice(i));
    }
    return this.listTag(kind, value ?? start, out, own);
  }

  listTag(kind, start, items, own = false) {
    if (kind === 'bullet') return `<ul>${items.join('\n')}</ul>`;
    const type = { decimal: '1', lowerLetter: 'a', upperLetter: 'A', lowerRoman: 'i', upperRoman: 'I' }[kind];
    return `<ol type="${type}"${start > 1 ? ` start="${start}"` : ''}${own ? ' style="list-style:none"' : ''}>${items.join('\n')}</ol>`;
  }

  page(title, style, body) {
    return `<!DOCTYPE html>\n<html lang="id">\n<head>\n<meta charset="UTF-8">\n<meta name="viewport" content="width=device-width, initial-scale=1">\n<title>${escapeXml(title)}</title>\n<style>\n${style}\n</style>\n</head>\n<body>\n${body}\n</body>\n</html>\n`;
  }

  flow() {
    const { doc } = this;
    const widest = Math.max(...doc.pages.map((pg) => pg.width));
    const style = [
      `body{margin:0;padding:24px;background:#eef1f5;color:#000;font:${css(doc.body)}pt/1.35 ${fontStack(this.font)}}`,
      `section{box-sizing:border-box;max-width:${css(widest)}pt;margin:0 auto 24px;padding:36pt 42pt;background:#fff;box-shadow:0 1px 6px rgba(0,0,0,.15);overflow-x:auto}`,
      'p,h1,h2,h3,h4,h5,h6{margin:0 0 .6em}ul,ol{margin:0 0 .6em;padding-left:2em}table{border-collapse:collapse;margin:0 0 .8em;table-layout:fixed}td,th{padding:2pt 4pt;vertical-align:top;overflow-wrap:break-word}',
      'img{max-width:100%;height:auto}figure{margin:0 0 .8em}header,footer{color:#444}.kolom{display:flex;gap:24pt}.kolom>div{min-width:0}.tab{display:inline-block;width:3em}',
      '@media print{body{background:#fff;padding:0}section{box-shadow:none;break-after:page}}',
    ].join('\n');
    const body = doc.pages.map((pg) => {
      const back = pg.images.filter((i) => i.behind).map((i) => `<figure>${this.image(i)}</figure>`).join('\n');
      const head = pg.headerBlocks.length ? `<header>${this.blocks(pg.headerBlocks)}</header>\n` : '';
      const foot = pg.footerBlocks.length ? `\n<footer>${this.blocks(pg.footerBlocks)}</footer>` : '';
      return `<section id="hal-${pg.number}" data-page="${pg.number}">\n${head}${back}${this.blocks(pg.blocks)}${foot}\n</section>`;
    });
    return this.page(doc.title, style, body.join('\n'));
  }

  /** Posisi persis: satu SVG per halaman; teksnya tetap bisa dipilih, dicari, dan dibaca pembaca layar. */
  layout() {
    const { doc } = this;
    const n = css;
    const textLine = (chars, x, y, angle, width, hidden) => {
      const spans = toRuns(chars, median(chars.map((c) => c.s.size)), y).filter((r) => !r.image).map((r) => {
        const inner = `<tspan font-family="${escapeXml(fontStack(r.s.font))}" font-size="${n(r.s.size)}"${r.s.bold ? ' font-weight="bold"' : ''}${r.s.italic ? ' font-style="italic"' : ''} fill="#${r.s.color}"${r.script ? ` dy="${n(r.script === 'sup' ? -r.s.size * 0.5 : r.s.size * 0.2)}"` : ''}${r.u ? ' text-decoration="underline"' : r.st ? ' text-decoration="line-through"' : ''}>${escapeXml(r.text)}</tspan>${r.script ? `<tspan dy="${n(r.script === 'sup' ? r.s.size * 0.5 : -r.s.size * 0.2)}">\u200b</tspan>` : ''}`;
        return this.link(r.link, inner);
      });
      const turn = angle ? ` transform="rotate(${n(angle)} ${n(x)} ${n(y)})"` : '';
      return `<text xml:space="preserve" x="${n(x)}" y="${n(y)}"${width > 1 ? ` textLength="${n(width)}" lengthAdjust="spacingAndGlyphs"` : ''}${turn}${hidden ? ' opacity="0"' : ''}>${spans.join('')}</text>`;
    };
    const body = doc.pages.map((pg) => {
      const layers = [
        ...pg.images.map((i) => ({ z: i.z, svg: this.link(i.link, `<image x="${n(i.x0)}" y="${n(i.y0)}" width="${n(i.x1 - i.x0)}" height="${n(i.y1 - i.y0)}" preserveAspectRatio="none" href="${dataUri(i)}"><title>${escapeXml(i.alt || 'Gambar')}</title></image>`) })),
        ...pg.shapes.fills.map((f) => ({ z: f.z, svg: `<rect x="${n(f.x0)}" y="${n(f.y0)}" width="${n(f.x1 - f.x0)}" height="${n(f.y1 - f.y0)}" fill="#${f.color}"${f.alpha < 0.99 ? ` fill-opacity="${n(f.alpha)}"` : ''}/>` })),
        ...pg.shapes.rules.map((r) => ({ z: r.z, svg: r.o === 'h' ? `<line x1="${n(r.a)}" y1="${n(r.pos)}" x2="${n(r.b)}" y2="${n(r.pos)}" stroke="#${r.color}" stroke-width="${n(r.w)}"/>` : `<line x1="${n(r.pos)}" y1="${n(r.a)}" x2="${n(r.pos)}" y2="${n(r.b)}" stroke="#${r.color}" stroke-width="${n(r.w)}"/>` })),
      ].sort((a, b) => a.z - b.z);
      const hide = pg.scanText;
      const texts = readingOrder(pg.segs).map((s) => textLine(s.chars, s.x0, s.base, 0, s.x1 - s.x0, hide));
      const turned = pg.rotated.map((l) => textLine(l.chars, l.ox, l.oy, l.angle, 0, hide));
      return `<section id="hal-${pg.number}" data-page="${pg.number}"><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${n(pg.width)} ${n(pg.height)}" style="width:${n(pg.width)}pt" role="document" aria-label="Halaman ${pg.number}">\n${layers.map((l) => l.svg).join('\n')}\n${[...texts, ...turned].join('\n')}\n</svg></section>`;
    });
    const style = 'body{margin:0;padding:24px;background:#eef1f5;text-align:center}section{margin:0 auto 24px}svg{max-width:100%;height:auto;background:#fff;box-shadow:0 1px 6px rgba(0,0,0,.15)}@media print{body{padding:0;background:#fff}section{margin:0;break-after:page}svg{box-shadow:none}}';
    return this.page(doc.title, style, body.join('\n'));
  }
}

/** Konversi PDF ke satu berkas HTML mandiri (gambar ikut di dalamnya). */
async function pdfToHtml(payload = {}, onProgress) {
  try {
    const mode = payload.mode || 'flow';
    checkMode(mode, ['flow', 'layout'], 'Mode HTML');
    const precise = mode === 'layout';
    const doc = await analyzeDocument(payload, onProgress, precise ? { keepText: true, noTables: true, keepBack: true } : { running: true });
    const writer = new HtmlWriter(doc);
    if (!precise && doc.pages.some((pg) => pg.decor)) doc.warnings.push('Hiasan latar (bingkai, bidang warna di belakang teks) tidak ikut dalam HTML mengalir. Pakai mode tata letak bila hiasannya diperlukan.');
    return finish(doc, Buffer.from(precise ? writer.layout() : writer.flow(), 'utf8'), payload, '.html', { mode });
  } catch (err) {
    return officeFailure(err, 'Gagal mengonversi PDF ke HTML.');
  }
}

module.exports = {
  analyzeDocument,
  pdfToWord,
  pdfToExcel,
  pdfToPptx,
  pdfToHtml,
};
