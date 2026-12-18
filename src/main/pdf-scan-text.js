// ============================================================================
// TEKS PINDAIAN — membaca tulisan di gambar hasil pindai supaya bisa disunting seperti teks biasa.
//
// Lapisan OCR memberi tahu kata apa ada di mana, tetapi hurufnya tidak terlihat; yang dilihat pengguna adalah gambarnya.
//   ScanSheet      potongan halaman yang sudah ditegakkan menurut arah tulisannya
//   readLine()     tinta tiap kata di satu baris, terpisah dari garis tabel dan warna kertasnya
//   StyleMatcher   font, ukuran, dan warna yang paling mirip dengan tinta itu
//   patchOver()    tambalan sewarna kertas yang hanya menutup tinta kata tertentu
//
// Kerangka tulisan: u searah bacaan, v ke bawah, satuan titik PDF. Semua letak yang keluar dari berkas ini memakainya.
// ============================================================================
const core = require('./pdf-core');
const fontCatalog = require('./font-catalog');

const { destroyQuietly } = core;
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const median = (list) => {
  if (!list.length) return 0;
  const sorted = [...list].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};

// ============================================================================
// 1. GAMBAR HALAMAN
// ============================================================================
class ScanSheet {
  /** @param frame {cos, sin} arah tulisan; @param box [u0, v0, u1, v1]; @param scale piksel per titik */
  constructor(mupdf, page, { cos, sin }, box, scale) {
    this.scale = scale;
    [this.u0, this.v0] = box;
    this.width = Math.max(1, Math.ceil((box[2] - box[0]) * scale));
    this.height = Math.max(1, Math.ceil((box[3] - box[1]) * scale));
    const matrix = [cos * scale, -sin * scale, sin * scale, cos * scale, -box[0] * scale, -box[1] * scale];
    let pixmap = null;
    let device = null;
    try {
      pixmap = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, this.width, this.height], false);
      pixmap.clear(255);
      device = new mupdf.DrawDevice(matrix, pixmap);
      core.drawPage(mupdf, page, device, mupdf.Matrix.identity, { annotations: false, fields: false });
      device.close();
      const stride = pixmap.getStride();
      const row = this.width * 3;
      const pixels = pixmap.getPixels();
      this.rgb = Buffer.allocUnsafe(row * this.height);
      for (let y = 0; y < this.height; y++) this.rgb.set(pixels.subarray(y * stride, y * stride + row), y * row);
    } finally {
      destroyQuietly(device, pixmap);
    }
  }
}

// ============================================================================
// 2. KERTAS & TINTA SATU BARIS
// ============================================================================
/** Batas Otsu pada histogram 0..255. */
function splitLevel(hist) {
  let total = 0;
  let sum = 0;
  for (let i = 0; i < 256; i++) {
    total += hist[i];
    sum += i * hist[i];
  }
  let below = 0;
  let sumBelow = 0;
  let best = 0;
  let level = 0;
  for (let i = 0; i < 255; i++) {
    below += hist[i];
    sumBelow += i * hist[i];
    const above = total - below;
    if (!below || !above) continue;
    const gap = sumBelow / below - (sum - sumBelow) / above;
    const between = below * above * gap * gap;
    if (between > best) {
      best = between;
      level = i;
    }
  }
  return level;
}

/** Warna kertas di sepanjang pita baris: warna terbanyak tiap kolom, karena pindaian sering lebih gelap di satu sisi. */
function paperAlong(sheet, x0, y0, w, h, tile) {
  const count = Math.max(1, Math.round(w / tile));
  const colors = [];
  const hist = new Uint32Array(66);
  for (let c = 0; c < count; c++) {
    const from = x0 + Math.floor((c * w) / count);
    const to = x0 + Math.floor(((c + 1) * w) / count);
    const each = (fn) => {
      for (let y = y0; y < y0 + h; y++) {
        for (let x = from, i = (y * sheet.width + from) * 3; x < to; x++, i += 3) fn(i, (sheet.rgb[i] * 77 + sheet.rgb[i + 1] * 150 + sheet.rgb[i + 2] * 29) >> 8);
      }
    };
    hist.fill(0);
    each((_, lum) => hist[(lum >> 2) + 1]++);
    let peak = 1;
    for (let i = 1; i <= 64; i++) if (hist[i - 1] + hist[i] * 2 + hist[i + 1] > hist[peak - 1] + hist[peak] * 2 + hist[peak + 1]) peak = i;
    const middle = (peak - 1) * 4 + 2;
    const sum = [0, 0, 0, 0];
    each((i, lum) => {
      if (Math.abs(lum - middle) > 7) return;
      sum[0] += sheet.rgb[i];
      sum[1] += sheet.rgb[i + 1];
      sum[2] += sheet.rgb[i + 2];
      sum[3]++;
    });
    colors.push([sum[0], sum[1], sum[2]].map((v) => v / Math.max(1, sum[3])));
  }
  // Kolom yang tertutup huruf tebal atau bidang gelap mengikuti kolom di sekitarnya.
  const brightness = colors.map((c) => c[0] + c[1] + c[2]);
  return colors.map((color, c) => {
    const near = [];
    for (let k = Math.max(0, c - 2); k <= Math.min(count - 1, c + 2); k++) near.push(k);
    const usual = median(near.map((k) => brightness[k]));
    if (Math.abs(brightness[c] - usual) < 60) return color;
    return colors[near.reduce((a, k) => (Math.abs(brightness[k] - usual) < Math.abs(brightness[a] - usual) ? k : a), near[0])];
  });
}

/** Warna kertas di posisi `x` (0..1 sepanjang pita), berangsur dari kolom ke kolom. */
function paperAt(colors, x, channel) {
  const p = clamp(x * colors.length - 0.5, 0, colors.length - 1);
  const i = Math.floor(p);
  const j = Math.min(colors.length - 1, i + 1);
  return colors[i][channel] + (colors[j][channel] - colors[i][channel]) * (p - i);
}

/** Bidang bertanda, dilebarkan `r` piksel ke segala arah. */
function widen(map, w, h, r) {
  const pass = (from, lines, length, across, along) => {
    const to = new Uint8Array(w * h);
    for (let i = 0; i < lines; i++) {
      let last = -Infinity;
      for (let k = 0, q = i * across; k < length; k++, q += along) {
        if (from[q]) last = k;
        if (k - last <= r) to[q] = 1;
      }
      last = Infinity;
      for (let k = length - 1, q = i * across + k * along; k >= 0; k--, q -= along) {
        if (from[q]) last = k;
        if (last - k <= r) to[q] = 1;
      }
    }
    return to;
  };
  return pass(pass(map, h, w, w, 1), w, h, 1, w);
}

const RULE = 1;

/**
 * Pisahkan tinta satu baris menurut katanya.
 * @param line { v: garis dasar, size: tinggi huruf, words: [{ u0, u1 }] } — perkiraan dari lapisan OCR
 * @returns null bila tidak ada tinta, atau { words: [{ u0, v0, u1, v1, cu, cv: titik berat, spread } | null], underlines: [{ u0, u1 }], … }
 */
function readLine(sheet, { v, size, words }) {
  const s = sheet.scale;
  const em = size * s;
  const toX = (u) => (u - sheet.u0) * s;
  const base = (v - sheet.v0) * s;
  const x0 = clamp(Math.floor(toX(Math.min(...words.map((w) => w.u0)) - 1.2 * size)), 0, sheet.width);
  const x1 = clamp(Math.ceil(toX(Math.max(...words.map((w) => w.u1)) + 1.2 * size)), 0, sheet.width);
  const y0 = clamp(Math.floor(base - 2 * em), 0, sheet.height);
  const y1 = clamp(Math.ceil(base + 1.3 * em), 0, sheet.height);
  const [w, h] = [x1 - x0, y1 - y0];
  const top = clamp(Math.floor(base - 1.1 * em) - y0, 0, h);
  const bottom = clamp(Math.ceil(base + 0.45 * em) - y0, 0, h);
  if (w < 4 || bottom - top < 4) return null;

  const paper = paperAlong(sheet, x0, y0 + top, w, bottom - top, 1.5 * em);
  const across = [0, 1, 2].map((k) => Float32Array.from({ length: w }, (_, x) => paperAt(paper, (x + 0.5) / w, k)));
  const depth = new Uint8Array(w * h); // beda dari warna kertas
  const hist = new Uint32Array(256);
  for (let y = 0; y < h; y++) {
    let i = ((y + y0) * sheet.width + x0) * 3;
    for (let x = 0; x < w; x++, i += 3) {
      const d = Math.max(Math.abs(sheet.rgb[i] - across[0][x]), Math.abs(sheet.rgb[i + 1] - across[1][x]), Math.abs(sheet.rgb[i + 2] - across[2][x]));
      depth[y * w + x] = d;
      if (y >= top && y < bottom) hist[Math.round(d)]++;
    }
  }
  let deepest = 255;
  while (deepest > 0 && !hist[deepest]) deepest--;
  if (deepest < 40) return null;
  const level = Math.max(16, splitLevel(hist) * 0.6);

  // Garis tabel dan garis bawah jauh lebih panjang daripada goresan huruf mana pun.
  const mark = new Uint8Array(w * h);
  const runs = [];
  const longRow = 2.2 * em;
  const longColumn = 1.6 * em;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (depth[y * w + x] < level) continue;
      let to = x + 1;
      while (to < w && depth[y * w + to] >= level) to++;
      if (to - x >= longRow) {
        for (let k = x; k < to; k++) mark[y * w + k] = RULE;
        runs.push({ y, from: x, to });
      }
      x = to;
    }
  }
  for (let x = 0; x < w; x++) {
    for (let y = 0; y < h; y++) {
      if (depth[y * w + x] < level) continue;
      let to = y + 1;
      while (to < h && depth[to * w + x] >= level) to++;
      if (to - y >= longColumn) for (let k = y; k < to; k++) mark[k * w + x] = RULE;
      y = to;
    }
  }

  // Goresan yang menyambung = satu huruf atau sebagian huruf.
  const label = new Int32Array(w * h);
  const stack = [];
  const parts = [];
  const near = [-w - 1, -w, -w + 1, -1, 1, w - 1, w, w + 1];
  for (let start = 0; start < label.length; start++) {
    if (label[start] || mark[start] || depth[start] < level) continue;
    const id = parts.length + 1;
    const part = { id, x0: w, y0: h, x1: 0, y1: 0, word: -1 };
    parts.push(part);
    label[start] = id;
    stack.push(start);
    while (stack.length) {
      const p = stack.pop();
      const x = p % w;
      const y = (p - x) / w;
      if (x < part.x0) part.x0 = x;
      if (x >= part.x1) part.x1 = x + 1;
      if (y < part.y0) part.y0 = y;
      if (y >= part.y1) part.y1 = y + 1;
      for (const step of near) {
        const q = p + step;
        if (q < 0 || q >= label.length || label[q] || mark[q] || depth[q] < level) continue;
        const qx = q % w;
        if (Math.abs(qx - x) > 1) continue;
        label[q] = id;
        stack.push(q);
      }
    }
  }

  const spans = words.map((word) => [toX(word.u0) - x0, toX(word.u1) - x0]);
  const line = base - y0;
  for (const part of parts) {
    const cy = (part.y0 + part.y1) / 2;
    const inside = Math.min(part.y1, line + 0.4 * em) - Math.max(part.y0, line - 1.1 * em);
    if (cy < line - 1.05 * em || cy > line + 0.34 * em || inside < 0.5 * (part.y1 - part.y0)) continue; // milik baris tetangga
    if (part.x1 - part.x0 > longRow && part.y1 - part.y0 < 0.2 * em) continue; // sisa garis
    const cx = (part.x0 + part.x1) / 2;
    let best = 0.2 * em;
    spans.forEach(([a, b], i) => {
      const far = Math.max(a - cx, cx - b, 0);
      if (far < best || (far === 0 && part.word < 0)) {
        best = far;
        part.word = i;
      }
    });
  }

  const toU = (x) => sheet.u0 + (x + x0) / s;
  const toV = (y) => sheet.v0 + (y + y0) / s;
  const found = words.map((_, i) => {
    const mine = parts.filter((part) => part.word === i);
    const each = (fn) => {
      for (const part of mine) for (let y = part.y0; y < part.y1; y++) for (let x = part.x0; x < part.x1; x++) if (label[y * w + x] === part.id) fn(x, y, depth[y * w + x]);
    };
    let deepest = 0;
    each((_x, _y, d) => {
      if (d > deepest) deepest = d;
    });
    // Tepi huruf ada di separuh kepekatannya; kaburnya pindaian di luar itu tidak ikut menambah ukuran.
    const box = { x0: w, y0: h, x1: 0, y1: 0 };
    each((x, y, d) => {
      if (d < 0.42 * deepest) return;
      if (x < box.x0) box.x0 = x;
      if (x >= box.x1) box.x1 = x + 1;
      if (y < box.y0) box.y0 = y;
      if (y >= box.y1) box.y1 = y + 1;
    });
    if (box.y1 - box.y0 < 2 || box.x1 - box.x0 < 1) return null;
    // Titik berat dan sebaran tinta: pengaburan melebarkan tepi huruf, tetapi tidak menggeser keduanya.
    const sum = { all: 0, x: 0, y: 0, xx: 0 };
    for (let y = Math.max(0, box.y0 - 2); y < Math.min(h, box.y1 + 2); y++) {
      for (let x = Math.max(0, box.x0 - 2); x < Math.min(w, box.x1 + 2); x++) {
        const p = y * w + x;
        if (mark[p] || (label[p] && parts[label[p] - 1].word !== i) || depth[p] < 0.06 * deepest) continue;
        sum.all += depth[p];
        sum.x += depth[p] * (x + 0.5);
        sum.y += depth[p] * (y + 0.5);
        sum.xx += depth[p] * (x + 0.5) ** 2;
      }
    }
    const [cx, cy] = [sum.x / sum.all, sum.y / sum.all];
    const spread = Math.sqrt(Math.max(0, sum.xx / sum.all - cx * cx)) / s;
    return { ...box, deepest, u0: toU(box.x0), u1: toU(box.x1), v0: toV(box.y0), v1: toV(box.y1), cu: toU(cx), cv: toV(cy), spread };
  });

  // Garis bawah: persis di bawah huruf dan tidak lebih panjang dari tulisannya. Yang lebih panjang adalah garis tabel.
  const left = Math.min(...spans.map((p) => p[0])) - 0.5 * em;
  const right = Math.max(...spans.map((p) => p[1])) + 0.5 * em;
  const underlines = [];
  for (const run of runs) {
    const below = run.y - line;
    if (below < 0.02 * em || below > 0.34 * em || run.from < left || run.to > right) continue;
    const same = underlines.find((u) => run.from < u.to && run.to > u.from);
    if (same) Object.assign(same, { from: Math.min(same.from, run.from), to: Math.max(same.to, run.to), y0: Math.min(same.y0, run.y), y1: Math.max(same.y1, run.y + 1) });
    else underlines.push({ from: run.from, to: run.to, y0: run.y, y1: run.y + 1 });
  }
  for (const u of underlines) Object.assign(u, { u0: toU(u.from), u1: toU(u.to), v0: toV(u.y0), v1: toV(u.y1) });

  return { sheet, x0, y0, w, h, em, level, paper, depth, label, parts, mark, words: found, underlines: underlines.filter((u) => u.y1 - u.y0 < 0.2 * em) };
}

// ============================================================================
// 3. GAYA TULISAN
// ============================================================================
const ART = 48; // piksel per em gambar pembanding

/** Font kandidat: yang umum dipakai surat, laporan, dan formulir, dan memang terpasang. Urutannya menentukan bila hasilnya seri. */
function candidateFamilies() {
  const rare = new Set(['Arial Black', 'Impact', 'Lucida Sans Unicode', 'Comic Sans MS']);
  return fontCatalog.getAvailableFontsForUI().popular.map((f) => f.name).filter((name) => !rare.has(name));
}

class StyleMatcher {
  constructor(mupdf, painter) {
    this.mupdf = mupdf;
    this.painter = painter;
    this.cache = new Map();
  }

  /** Bentuk sebuah kata pada ukuran 1: kotak dan titik berat tintanya terhadap titik awal garis dasar (em), lebar majunya, dan gambarnya. */
  art(text, { fontFamily, bold = false, italic = false }) {
    const key = `${fontFamily}|${bold ? 1 : 0}${italic ? 1 : 0}|${text}`;
    if (this.cache.has(key)) return this.cache.get(key);
    const art = this.draw(text, fontFamily, bold, italic);
    if (this.cache.size > 6000) this.cache.clear();
    this.cache.set(key, art);
    return art;
  }

  draw(text, family, bold, italic) {
    const { mupdf } = this;
    const line = this.painter.layout(text, { family, bold, italic, size: ART });
    if (!line.runs.length) return null;
    const pad = ART;
    const width = Math.ceil(line.width) + pad * 2;
    const height = Math.ceil(ART * 2);
    const base = Math.round(ART * 1.35);
    let pixmap = null;
    let device = null;
    const texts = [];
    try {
      pixmap = new mupdf.Pixmap(mupdf.ColorSpace.DeviceGray, [0, 0, width, height], false);
      pixmap.clear(255);
      device = new mupdf.DrawDevice(mupdf.Matrix.identity, pixmap);
      let x = pad;
      for (const run of line.runs) {
        const glyphs = new mupdf.Text();
        texts.push(glyphs);
        glyphs.showString(run.face.font, [ART, 0, (run.face.synthItalic ? 0.2126 : 0) * ART, -ART, x, base], run.text);
        device.fillText(glyphs, mupdf.Matrix.identity, mupdf.ColorSpace.DeviceGray, [0], 1);
        x += run.width;
      }
      device.close();
      const stride = pixmap.getStride();
      const pixels = pixmap.getPixels();
      let [x0, y0, x1, y1] = [width, height, 0, 0];
      for (let row = 0; row < height; row++) {
        for (let col = 0; col < width; col++) {
          if (pixels[row * stride + col] > 150) continue;
          if (col < x0) x0 = col;
          if (col >= x1) x1 = col + 1;
          if (row < y0) y0 = row;
          if (row >= y1) y1 = row + 1;
        }
      }
      if (x1 <= x0) return { advance: line.width / ART, empty: true };
      const [w, h] = [x1 - x0, y1 - y0];
      const ink = new Uint8Array(w * h);
      const sum = { all: 0, x: 0, y: 0, xx: 0 };
      for (let row = 0; row < h; row++) {
        for (let col = 0; col < w; col++) {
          const v = 255 - pixels[(row + y0) * stride + col + x0];
          ink[row * w + col] = v;
          sum.all += v;
          sum.x += v * (col + 0.5);
          sum.y += v * (row + 0.5);
          sum.xx += v * (col + 0.5) ** 2;
        }
      }
      const cx = sum.x / sum.all;
      return {
        cu: (cx + x0 - pad) / ART, cv: (sum.y / sum.all + y0 - base) / ART, spread: Math.sqrt(Math.max(0, sum.xx / sum.all - cx * cx)) / ART,
        advance: line.width / ART, left: (x0 - pad) / ART, right: (x1 - pad) / ART, top: (y0 - base) / ART, bottom: (y1 - base) / ART, w, h, ink,
        pure: line.runs.length === 1 && line.runs[0].face.family.toLowerCase() === family.toLowerCase() && !line.runs[0].face.synthBold && !line.runs[0].face.synthItalic,
      };
    } finally {
      destroyQuietly(device, pixmap, ...texts);
    }
  }

  /** Kemiripan tinta sebuah kata dengan font tertentu. @returns { score, up: ukuran menurut tinggi, along: ukuran menurut lebar } */
  compare(sample, style) {
    const art = this.art(sample.text, style);
    if (!art || art.empty || !art.pure) return null;
    const { w, h, soft, mean } = sample;
    // Gambar pembanding diciutkan seukuran tinta di pindaian.
    const small = new Float32Array(w * h);
    let sum = 0;
    for (let y = 0; y < h; y++) {
      const from = Math.floor((y * art.h) / h);
      const to = Math.max(from + 1, Math.floor(((y + 1) * art.h) / h));
      for (let x = 0; x < w; x++) {
        const a = Math.floor((x * art.w) / w);
        const b = Math.max(a + 1, Math.floor(((x + 1) * art.w) / w));
        let total = 0;
        for (let r = from; r < to; r++) for (let c = a; c < b; c++) total += art.ink[r * art.w + c];
        const value = total / ((to - from) * (b - a));
        small[y * w + x] = value;
        sum += value;
      }
    }
    const average = sum / small.length;
    const alike = likeness(soften(soften(small, w, h), w, h), soft);
    const up = h / (art.bottom - art.top);
    const along = w / (art.right - art.left);
    const stretch = Math.max(0, Math.abs(Math.log(along / up)) - 1 / h);
    const weight = Math.abs(Math.log(Math.max(1, average) / Math.max(1, mean)));
    return { score: alike - 1.2 * stretch - 0.22 * weight - (style.italic ? 0.05 : 0), alike, up, along };
  }

  /** Rata-rata kemiripan beberapa kata; kata yang hurufnya tidak ada di font itu dilewati. */
  judge(samples, style) {
    const results = samples.map((sample) => this.compare(sample, style)).filter(Boolean);
    if (results.length < Math.max(1, samples.length / 2)) return null;
    const total = results.reduce((a, r) => a + r.score, 0) / results.length;
    return { style, score: total, alike: results.reduce((a, r) => a + r.alike, 0) / results.length };
  }

  /** Font yang paling cocok untuk sekumpulan kata, dari yang terbaik. */
  rank(samples, styles) {
    return styles
      .map((style, order) => ({ result: this.judge(samples, style), order }))
      .filter((x) => x.result)
      .sort((a, b) => b.result.score - a.result.score - (a.order - b.order) * 1e-4)
      .map((x) => x.result);
  }
}

/** Korelasi dua gambar seukuran: 1 = bentuknya sama. */
function likeness(a, b) {
  let [meanA, meanB] = [0, 0];
  for (let i = 0; i < a.length; i++) {
    meanA += a[i] / a.length;
    meanB += b[i] / b.length;
  }
  let [both, mine, theirs] = [0, 0, 0];
  for (let i = 0; i < a.length; i++) {
    const p = a[i] - meanA;
    const q = b[i] - meanB;
    both += p * q;
    mine += p * p;
    theirs += q * q;
  }
  return both / Math.sqrt(Math.max(1, mine * theirs));
}

/** Dikaburkan sedikit: huruf di kata panjang bergeser sepersekian piksel dan pindaian tidak pernah setajam font. */
function soften(a, w, h) {
  const out = new Float32Array(a.length);
  for (let y = 0; y < h; y++) {
    const up = (y > 0 ? y - 1 : y) * w;
    const down = (y + 1 < h ? y + 1 : y) * w;
    for (let x = 0; x < w; x++) {
      const l = x > 0 ? x - 1 : x;
      const r = x + 1 < w ? x + 1 : x;
      const i = y * w;
      out[i + x] = (a[i + x] * 4 + (a[i + l] + a[i + r] + a[up + x] + a[down + x]) * 2 + a[up + l] + a[up + r] + a[down + l] + a[down + r]) / 16;
    }
  }
  return out;
}

/**
 * Tinta sebuah kata sebagai gambar kecil, siap dibandingkan.
 * @param full kepekatan tinta terbesar di halaman: goresan tipis yang memudar tetap terhitung tipis, bukan tebal dan kelabu
 */
function sampleOf(read, index, text, full = 0) {
  const box = read.words[index];
  if (!box) return null;
  const [w, h] = [box.x1 - box.x0, box.y1 - box.y0];
  const ink = new Float32Array(w * h);
  const deepest = box.deepest > 0.6 * full ? Math.max(box.deepest, full) : box.deepest;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const p = (y + box.y0) * read.w + x + box.x0;
      const part = read.label[p];
      if (!part || read.parts[part - 1].word !== index) continue;
      ink[y * w + x] = read.depth[p];
    }
  }
  let sum = 0;
  for (let i = 0; i < ink.length; i++) {
    ink[i] = (ink[i] * 255) / deepest;
    sum += ink[i];
  }
  return { text, w, h, soft: soften(soften(ink, w, h), w, h), mean: sum / ink.length };
}

/**
 * Warna tinta yang sebenarnya. Goresan tipis di pindaian memudar sehingga bagian terpekatnya pun tampak kelabu, tetapi
 * jumlah tintanya tetap: dibagi luas huruf yang sama di font aslinya, kepekatannya ketahuan.
 * @param words [{ word, index, read }]; @param size ukuran huruf (titik)
 */
function inkColor(words, matcher, style, size) {
  const taken = [0, 0, 0];
  let area = 0;
  const seen = [];
  for (const { word, index, read } of words) {
    const box = read.words[index];
    const art = matcher.art(word.text, style);
    const { sheet } = read;
    const paper = [0, 1, 2].map((k) => paperAt(read.paper, ((box.x0 + box.x1) / 2 + 0.5) / read.w, k));
    const loss = (x, y) => {
      const i = ((y + read.y0) * sheet.width + x + read.x0) * 3;
      return [0, 1, 2].map((k) => paper[k] - sheet.rgb[i + k]);
    };
    for (let y = Math.max(0, box.y0 - 2); y < Math.min(read.h, box.y1 + 2); y++) {
      for (let x = Math.max(0, box.x0 - 2); x < Math.min(read.w, box.x1 + 2); x++) {
        const p = y * read.w + x;
        const owner = read.label[p] ? read.parts[read.label[p] - 1].word : index;
        if (owner !== index || read.mark[p]) continue;
        const gone = loss(x, y);
        if (art && !art.empty) gone.forEach((v, k) => (taken[k] += v));
        if (read.depth[p] >= 0.9 * box.deepest) seen.push([read.depth[p], gone, paper]);
      }
    }
    if (art && !art.empty) area += (art.ink.reduce((sum, v) => sum + v, 0) / 255) * ((size * sheet.scale) / ART) ** 2;
  }
  if (!seen.length) return [0, 0, 0];
  seen.sort((x, y) => y[0] - x[0]);
  const top = seen.slice(0, Math.max(1, Math.ceil(seen.length / 4)));
  const mean = (pick) => [0, 1, 2].map((k) => top.reduce((sum, item) => sum + item[pick][k], 0) / top.length);
  const [measured, paper] = [mean(1), mean(2)];
  const strong = measured.reduce((best, v, k) => (Math.abs(v) > Math.abs(measured[best]) ? k : best), 0);
  const real = area > 0 ? taken[strong] / area / measured[strong] : 1;
  const limit = Math.min(...measured.map((v, k) => (v > 1 ? paper[k] / v : v < -1 ? (paper[k] - 255) / v : Infinity)));
  const factor = clamp(real, 1, Math.max(1, limit));
  return measured.map((v, k) => clamp(paper[k] - v * factor, 0, 255));
}

// ============================================================================
// 4. MENGHAPUS TINTA
// ============================================================================
/**
 * Tambalan untuk menutup tinta kata-kata `gone` di satu baris. Garis tabel dan kata di sebelahnya tidak tersentuh.
 * @param underlines garis bawah yang ikut dihapus
 * @returns null bila tidak ada tinta, atau { u0, v0, u1, v1, width, height, mask (1 bit per piksel, 0 = ditutup), colors, count }
 */
function patchOver(read, gone, underlines = []) {
  const { w, h, label, parts, mark, depth, level, em } = read;
  const grow = Math.round(0.05 * em) + 1;
  const old = new Uint8Array(w * h); // tinta yang ditutup
  const kept = new Uint8Array(w * h); // tinta lain, yang tidak boleh tersentuh
  for (let q = 0; q < old.length; q++) {
    if (label[q] && gone.has(parts[label[q] - 1].word)) old[q] = 1;
    else if (label[q] || mark[q]) kept[q] = 1;
  }
  for (const line of underlines) {
    for (let y = Math.max(0, line.y0 - grow); y < Math.min(h, line.y1 + grow); y++) {
      for (let x = Math.max(0, line.from - grow); x < Math.min(w, line.to + grow); x++) {
        // Garis yang agak miring terputus menjadi potongan pendek di ujungnya; potongan itu bukan milik kata mana pun.
        const q = y * w + x;
        if (label[q] && parts[label[q] - 1].word >= 0 && !old[q]) continue;
        [old[q], kept[q]] = [1, 0];
      }
    }
  }
  // Pembaca PDF memperkecil gambar dan tambalannya sendiri-sendiri, sehingga tepi yang terlalu pas menyisakan bayangan
  // tulisan lama pada zoom kecil. Karena itu kertas kosong di sekitar hurufnya ikut tertutup.
  const tight = widen(old, w, h, grow);
  const loose = widen(old, w, h, Math.round(0.2 * em) + 1);
  const beside = widen(kept, w, h, 2);
  const cover = new Uint8Array(w * h);
  let [x0, y0, x1, y1] = [w, h, 0, 0];
  for (let y = 0, q = 0; y < h; y++) {
    for (let x = 0; x < w; x++, q++) {
      if (kept[q] || !(tight[q] || (loose[q] && !beside[q] && depth[q] < level))) continue;
      cover[q] = 1;
      if (x < x0) x0 = x;
      if (x >= x1) x1 = x + 1;
      if (y < y0) y0 = y;
      if (y >= y1) y1 = y + 1;
    }
  }
  if (x1 <= x0) return null;
  const [width, height] = [x1 - x0, y1 - y0];
  const row = (width + 7) >> 3;
  const mask = Buffer.alloc(row * height, 255);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) if (cover[(y + y0) * w + x + x0]) mask[y * row + (x >> 3)] &= ~(0x80 >> (x & 7));
  const steps = Math.max(1, Math.ceil(width / 16));
  const tone = Array.from({ length: steps }, (_, i) => [0, 1, 2].map((k) => Math.round(paperAt(read.paper, (x0 + ((i + 0.5) * width) / steps) / w, k))));
  const flat = tone.every((c) => c.every((value, k) => Math.abs(value - tone[0][k]) <= 1));
  const colors = flat ? [tone[0]] : tone;
  const { sheet } = read;
  return {
    u0: sheet.u0 + (x0 + read.x0) / sheet.scale, v0: sheet.v0 + (y0 + read.y0) / sheet.scale,
    u1: sheet.u0 + (x1 + read.x0) / sheet.scale, v1: sheet.v0 + (y1 + read.y0) / sheet.scale,
    width, height, mask, colors: Buffer.from(colors.flat()), count: colors.length,
  };
}

module.exports = { ScanSheet, StyleMatcher, readLine, sampleOf, inkColor, patchOver, candidateFamilies, median };
