// ============================================================================
// BANDINGKAN — perbedaan dua versi dokumen, halaman demi halaman.
//
//   comparePdfs   pasangan halaman, perubahan teks per kata, perubahan gambar/garis, isi komentar,
//                 laporan HTML, dan PDF bertanda
//
// Urutan kerjanya dari yang murah ke yang mahal: halaman yang objeknya sama persis dilewati lewat sidik jari, sisanya
// dipasangkan menurut kemiripan isi, lalu hanya pasangan itu yang teksnya di-diff dan gambarnya dibandingkan.
// Diff teks berjalan menyambung antarhalaman, sehingga kalimat yang hanya terdorong ke halaman berikutnya tidak
// dihitung sebagai perubahan.
// ============================================================================
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const core = require('./pdf-core');
const { buildTextLayer } = require('./pdf-text-layer');
const { listAnnotations } = require('./pdf-annot-model');

const { destroyQuietly, clamp } = core;

const FEW_WORDS = 5; // di bawah ini halaman dikenali dari gambarnya, bukan dari katanya
const PAIR_MIN = 0.3; // kemiripan terendah untuk dianggap halaman yang sama
const MOVED_MIN = 0.7;
const DPI = 150;
const TILE = 8;
const FAINT_TILE = TILE * TILE * 0.6;
const LEGACY_IMAGE_PAGES = 40;
const ANNOT_AUTHOR = 'Perbandingan Dokumen';

const breathe = () => new Promise(setImmediate);
const round5 = (v) => Math.round(v * 1e5) / 1e5;
const escapeHtml = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const shorten = (s, n) => (s.length > n ? `${s.slice(0, n).trimEnd()}…` : s);
const sum = (list) => list.reduce((total, v) => total + v, 0);

/** [0,1,2,5] → "1-3, 6" */
function pageList(indices) {
  const out = [];
  const list = [...new Set(indices)].sort((a, b) => a - b);
  for (let i = 0; i < list.length; i++) {
    const from = list[i];
    while (list[i + 1] === list[i] + 1) i++;
    out.push(from === list[i] ? `${from + 1}` : `${from + 1}-${list[i] + 1}`);
  }
  return out.length > 30 ? `${out.slice(0, 30).join(', ')}, dan lainnya` : out.join(', ');
}

// ============================================================================
// 1. SIDIK JARI HALAMAN
// ============================================================================
/** Kunci yang tidak memengaruhi tampilan atau menunjuk balik ke pohon dokumen. */
const SKIP_KEYS = new Set(['P', 'Popup', 'Kids', 'StructParent', 'StructParents', 'Metadata', 'PieceInfo', 'LastModified', 'M', 'NM', 'CreationDate', 'Thumb', 'B', 'ID', 'Length', 'Tabs']);
const FILTER_KEYS = new Set(['Filter', 'DecodeParms', 'DL']);
const isNamed = (obj, name) => obj.isName() && obj.asName() === name;
const sha1 = (data) => crypto.createHash('sha1').update(data).digest('base64');

/**
 * Pembuat sidik jari isi objek PDF, tidak bergantung pada nomor objek. Dua halaman dengan sidik jari yang sama pasti
 * tampil sama; yang berbeda belum tentu berbeda di layar, jadi hasilnya hanya dipakai untuk melewati kerja.
 */
function createHasher(pdfDoc, { comments = true } = {}) {
  const memo = new Map();
  const digest = (obj, depth) => {
    if (obj.isNull()) return '~';
    const number = obj.isIndirect() ? obj.asIndirect() : 0;
    if (number) {
      if (memo.has(number)) return memo.get(number);
      memo.set(number, 'siklus');
    }
    const value = describe(obj, depth);
    const out = value.length > 60 ? sha1(value) : value;
    if (number) memo.set(number, out);
    return out;
  };
  const describe = (obj, depth) => {
    if (depth > 60) return 'dalam';
    if (obj.isStream()) {
      const raw = isNamed(obj.get('Subtype'), 'Image');
      const buf = raw ? obj.readRawStream() : obj.readStream();
      try {
        return `s${entries(obj, depth, raw ? null : FILTER_KEYS)}${sha1(buf.asUint8Array())}`;
      } finally {
        destroyQuietly(buf);
      }
    }
    if (obj.isDictionary()) return entries(obj, depth, null);
    if (obj.isArray()) {
      const parts = [];
      for (let i = 0; i < obj.length; i++) parts.push(digest(obj.get(i), depth + 1));
      return `[${parts.join(' ')}]`;
    }
    if (obj.isName()) return `/${obj.asName()}`;
    if (obj.isString()) return `(${JSON.stringify(obj.asString())})`;
    if (obj.isNumber()) return String(Math.round(obj.asNumber() * 1e4) / 1e4);
    return obj.toString();
  };
  const entries = (dict, depth, skipMore) => {
    const type = dict.get('Type');
    // Tujuan tautan: halamannya sendiri dihitung terpisah.
    if (isNamed(type, 'Page') || isNamed(type, 'Pages')) return 'halaman';
    const widget = isNamed(dict.get('Subtype'), 'Widget');
    const parts = [];
    dict.forEach((v, k) => {
      const key = String(k);
      if (SKIP_KEYS.has(key) || skipMore?.has(key) || (key === 'Parent' && !widget)) return;
      parts.push(`${key}:${digest(v, depth + 1)}`);
    });
    return `<${parts.sort().join(' ')}>`;
  };

  const annotsOf = (annots) => {
    if (comments || !annots.isArray()) return digest(annots, 0);
    const fields = [];
    annots.forEach((annot) => isNamed(annot.get('Subtype'), 'Widget') && fields.push(digest(annot, 1)));
    return fields.join(' ');
  };

  // Lapisan yang dimatikan diatur di katalog, di luar halamannya.
  const salt = digest(core.getCatalog(pdfDoc).get('OCProperties'), 0);
  return (pageObj) => {
    const parts = [salt];
    for (const key of ['Resources', 'MediaBox', 'CropBox', 'Rotate']) parts.push(digest(pageObj.getInheritable(key), 0));
    for (const key of ['Contents', 'UserUnit', 'Group']) parts.push(digest(pageObj.get(key), 0));
    parts.push(annotsOf(pageObj.get('Annots')));
    return sha1(parts.join('|'));
  };
}

// ============================================================================
// 2. TEKS HALAMAN
// ============================================================================
const LIGATURES = ['ff', 'fi', 'fl', 'ffi', 'ffl', 'st', 'st']; // U+FB00–U+FB06
/** Beda cara menyimpan huruf yang sama bukan perubahan. NFKC sengaja tidak dipakai: "10²" akan menjadi "102". */
const plain = (t) =>
  t
    .normalize('NFC')
    .replace(/[ﬀ-ﬆ]/g, (c) => LIGATURES[c.charCodeAt(0) - 0xfb00])
    .replace(/[­​-‍⁠﻿]/g, '');

/** Tanda baca dibuang, kecuali yang mengubah nilai angka: 1.000, 10,5, dan -5. */
const stripPunctuation = (t) =>
  t
    .replace(/\p{Pd}/gu, (c, i) => (/\d/.test(t[i + 1] || '') ? c : ''))
    .replace(/[.,;:!?'"()[\]{}…‘’“”„«»•·]/g, (c, i, s) => (/\d/.test(s[i - 1] || '') && /\d/.test(s[i + 1] || '') ? c : ''));

function wordKey(text, options) {
  let key = plain(text);
  if (options.ignorePunctuation) key = stripPunctuation(key);
  if (options.ignoreCase) key = key.toLowerCase();
  return key;
}

/** Semua kata halaman yang terlihat, menurut urutan baca. `match` = kata pasangannya di dokumen lain. */
function readWords(page, info, options, intern) {
  const words = [];
  buildTextLayer(page).lines.forEach((line, li) => {
    for (const w of line.words) {
      if (w.x + w.w <= 0 || w.y + w.h <= 0 || w.x >= 1 || w.y >= 1) continue;
      const key = wordKey(w.t, options);
      if (!key) continue;
      words.push({ t: w.t, key, id: intern(key), x: w.x, y: w.y, w: w.w, h: w.h, joined: w.e, line: li, angle: line.a, page: info, pos: words.length, rank: 0, match: null });
    }
  });
  // Word menyimpan kop dan kaki sebelum isi; di daftar perubahan tempatnya tetap di atas dan di bawah.
  const zone = (w) => (w.y + w.h < 0.08 ? 0 : w.y > 0.92 ? 2 : 1);
  [...words].sort((x, y) => zone(x) - zone(y) || x.pos - y.pos).forEach((w, i) => (w.rank = i));
  return words;
}

/** Bagian halaman yang tertutup gambar, untuk membedakan hasil pindai dari halaman kosong. */
function imageCoverage(page) {
  const b = page.getBounds();
  const st = page.toStructuredText('preserve-images');
  let area = 0;
  try {
    st.walk({
      onImageBlock(r) {
        const w = Math.min(r[2], b[2]) - Math.max(r[0], b[0]);
        const h = Math.min(r[3], b[3]) - Math.max(r[1], b[1]);
        area = Math.max(area, Math.max(0, w) * Math.max(0, h));
      },
    });
  } finally {
    destroyQuietly(st);
  }
  return area / Math.max(1, (b[2] - b[0]) * (b[3] - b[1]));
}

// ============================================================================
// 3. DIFF URUTAN
// ============================================================================
/** Subbarisan terpanjang yang b-nya menaik; `list` sudah urut menurut a. */
function longestIncreasing(list) {
  const tails = [];
  const prev = new Int32Array(list.length).fill(-1);
  for (let i = 0; i < list.length; i++) {
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (list[tails[mid]].b < list[i].b) lo = mid + 1;
      else hi = mid;
    }
    if (lo > 0) prev[i] = tails[lo - 1];
    tails[lo] = i;
  }
  const out = [];
  for (let i = tails.length ? tails[tails.length - 1] : -1; i >= 0; i = prev[i]) out.push(list[i]);
  return out.reverse();
}

/** Rangkaian `gram` nilai yang muncul tepat sekali di kedua rentang. */
function uniqueAnchors(a, a0, a1, b, b0, b1, gram) {
  const scan = (s, from, to) => {
    const found = new Map();
    for (let i = from; i + gram <= to; i++) {
      const key = gram === 1 ? s[i] : `${s[i]},${s[i + 1]},${s[i + 2]}`;
      found.set(key, found.has(key) ? -1 : i);
    }
    return found;
  };
  const inB = scan(b, b0, b1);
  const list = [];
  for (const [key, i] of scan(a, a0, a1)) {
    const j = inB.get(key);
    if (i >= 0 && j !== undefined && j >= 0) list.push({ a: i, b: j });
  }
  return longestIncreasing(list.sort((x, y) => x.a - y.a));
}

/** Diff Myers untuk rentang kecil. */
function myers(a, a0, a1, b, b0, b1, match) {
  const n = a1 - a0;
  const m = b1 - b0;
  const max = n + m;
  const v = new Int32Array(2 * max + 3);
  const trace = [];
  for (let d = 0; d <= max; d++) {
    trace.push(v.slice(max - d, max + d + 1));
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[max + k - 1] < v[max + k + 1]) ? v[max + k + 1] : v[max + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[a0 + x] === b[b0 + y]) {
        x++;
        y++;
      }
      v[max + k] = x;
      if (x < n || y < m) continue;
      for (let e = d; e > 0; e--) {
        const at = (kk) => trace[e][kk + e];
        const kk = x - y;
        const from = kk === -e || (kk !== e && at(kk - 1) < at(kk + 1)) ? kk + 1 : kk - 1;
        const px = at(from);
        const py = px - from;
        while (x > px && y > py) match[a0 + --x] = b0 + --y;
        x = px;
        y = py;
      }
      while (x > 0 && y > 0) match[a0 + --x] = b0 + --y;
      return;
    }
  }
}

/**
 * Pasangan unsur yang sama dan urut di kedua sisi. Jangkar unik lebih dulu (patience) supaya dokumen panjang tetap
 * cepat, Myers untuk celah kecilnya.
 *
 * @returns {Int32Array} untuk setiap i: j di b, atau -1
 */
function diffSequence(a, b) {
  const match = new Int32Array(a.length).fill(-1);
  const stack = [[0, a.length, 0, b.length]];
  while (stack.length) {
    let [a0, a1, b0, b1] = stack.pop();
    while (a0 < a1 && b0 < b1 && a[a0] === b[b0]) match[a0++] = b0++;
    while (a0 < a1 && b0 < b1 && a[a1 - 1] === b[b1 - 1]) match[--a1] = --b1;
    if (a0 === a1 || b0 === b1) continue;
    if (a1 - a0 + (b1 - b0) <= 3000) {
      myers(a, a0, a1, b, b0, b1, match);
      continue;
    }
    let gram = 3;
    let anchors = uniqueAnchors(a, a0, a1, b, b0, b1, gram);
    if (!anchors.length) {
      gram = 1;
      anchors = uniqueAnchors(a, a0, a1, b, b0, b1, gram);
    }
    if (!anchors.length) {
      // Deretan panjang tanpa satu pun kata khas: dibagi menurut letaknya.
      const pieces = Math.ceil((a1 - a0 + (b1 - b0)) / 3000);
      const cut = (from, to, k) => from + Math.floor(((to - from) * k) / pieces);
      for (let k = 0; k < pieces; k++) myers(a, cut(a0, a1, k), cut(a0, a1, k + 1), b, cut(b0, b1, k), cut(b0, b1, k + 1), match);
      continue;
    }
    let pa = a0;
    let pb = b0;
    for (const { a: i, b: j } of anchors) {
      if (i < pa || j < pb) continue; // bertumpuk dengan jangkar sebelumnya
      for (let k = 0; k < gram; k++) match[i + k] = j + k;
      stack.push([pa, i, pb, j]);
      pa = i + gram;
      pb = j + gram;
    }
    stack.push([pa, a1, pb, b1]);
  }
  return match;
}

// ============================================================================
// 4. MEMASANGKAN HALAMAN
// ============================================================================
/** Kemiripan halaman 0..1. Kata yang jarang berbobot lebih: halaman dari satu templat baru mirip bila datanya sama. */
function createSimilarity(pages, thumbnail) {
  const frequency = new Map();
  for (const page of pages) {
    const counts = new Map();
    for (const w of page.words) counts.set(w.id, (counts.get(w.id) || 0) + 1);
    page.bag = [...counts].sort((x, y) => x[0] - y[0]);
    for (const [id] of page.bag) frequency.set(id, (frequency.get(id) || 0) + 1);
  }
  for (const page of pages) page.weight = sum(page.bag.map(([id, n]) => n / frequency.get(id)));

  /** Bagian yang sama: [semua kata, kata yang khas]. */
  const overlap = (p, q) => {
    let common = 0;
    let rare = 0;
    for (let i = 0, j = 0; i < p.bag.length && j < q.bag.length; ) {
      const [id, n] = p.bag[i];
      const [other, m] = q.bag[j];
      if (id === other) {
        common += Math.min(n, m);
        rare += Math.min(n, m) / frequency.get(id);
      }
      if (id <= other) i++;
      if (other <= id) j++;
    }
    return [(2 * common) / (p.words.length + q.words.length), (2 * rare) / (p.weight + q.weight)];
  };
  const textual = (p, q) => sum(overlap(p, q)) / 2;
  const isText = (p) => p.words.length >= FEW_WORDS;
  const similarity = (p, q) => {
    if (p.hash === q.hash) return 1;
    if (isText(p) && isText(q)) return textual(p, q);
    const a = thumbnail(p);
    const b = thumbnail(q);
    if (!a || !b) return 0;
    if (a.blank || b.blank) return a.blank && b.blank ? 1 : 0;
    let product = 0;
    for (let i = 0; i < a.data.length; i++) product += a.data[i] * b.data[i];
    const look = clamp((product - 0.5) * 2, 0, 1);
    return p.words.length && q.words.length ? (look + textual(p, q)) / 2 : look;
  };
  /** Halaman yang sama di tempat lain. Kata khasnya pun harus cocok, kalau tidak setiap slip gaji tampak dipindah. */
  const isMoved = (p, q) => p.hash === q.hash || (isText(p) && isText(q) ? Math.min(...overlap(p, q)) : similarity(p, q)) >= MOVED_MIN;
  return { similarity, isMoved };
}

/** Gambar mini kelabu yang dinormalkan, untuk mengenali halaman tanpa teks. */
function renderThumbnail(mupdf, page) {
  const size = 64;
  const b = page.getBounds();
  const px = core.pagePixmap(mupdf, page, mupdf.Matrix.scale(size / Math.max(1, b[2] - b[0]), size / Math.max(1, b[3] - b[1])), mupdf.ColorSpace.DeviceGray);
  try {
    const data = new Float64Array(size * size);
    const [w, h, stride] = [px.getWidth(), px.getHeight(), px.getStride()];
    const src = px.getPixels();
    for (let y = 0; y < Math.min(size, h); y++) for (let x = 0; x < Math.min(size, w); x++) data[y * size + x] = 255 - src[y * stride + x];
    const mean = sum(data) / data.length;
    const norm = Math.sqrt(data.reduce((s, v) => s + (v - mean) ** 2, 0));
    return norm < 8 ? { blank: true } : { blank: false, data: data.map((v) => (v - mean) / norm) };
  } finally {
    destroyQuietly(px);
  }
}

/** Pasangkan dua deret halaman dengan jumlah kemiripan terbesar, tanpa mengubah urutan. */
function alignPages(left, right, similarity) {
  const n = left.length;
  const m = right.length;
  if (!n || !m) return [];
  // Di dokumen raksasa yang seluruhnya berubah, cukup cari di sekitar letak yang sama.
  const band = n * m > 1e6 ? 100 + Math.abs(n - m) : Infinity;
  const value = (i, j) => {
    const s = Math.abs(i - j) > band ? 0 : similarity(left[i], right[j]);
    return s >= PAIR_MIN ? s * s : 0;
  };
  const best = Array.from({ length: n + 1 }, () => new Float64Array(m + 1));
  const gain = Array.from({ length: n }, () => new Float64Array(m));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      gain[i][j] = value(i, j);
      best[i][j] = Math.max(best[i + 1][j], best[i][j + 1], gain[i][j] ? gain[i][j] + best[i + 1][j + 1] : 0);
    }
  }
  const pairs = [];
  for (let i = 0, j = 0; i < n && j < m; ) {
    if (gain[i][j] && best[i][j] === gain[i][j] + best[i + 1][j + 1]) pairs.push([left[i++], right[j++]]);
    else if (best[i][j] === best[i + 1][j]) i++;
    else j++;
  }
  return pairs;
}

/**
 * Pasangan halaman menurut urutan baca: {a, b, moved}. a atau b null berarti halaman baru atau dihapus.
 * `prepare` membaca kata; dipanggil hanya untuk halaman yang sidik jarinya tidak ketemu di dokumen lain.
 */
async function matchPages(pagesA, pagesB, prepare, thumbnail) {
  const chain = [];
  const link = (a, b) => {
    a.mate = b;
    b.mate = a;
    chain.push([a, b]);
  };

  const ids = new Map();
  const idOf = (p) => (ids.has(p.hash) ? ids : ids.set(p.hash, ids.size)).get(p.hash);
  diffSequence(Int32Array.from(pagesA, idOf), Int32Array.from(pagesB, idOf)).forEach((j, i) => j >= 0 && link(pagesA[i], pagesB[j]));

  const free = (pages) => pages.filter((p) => !p.mate);
  const rest = [...free(pagesA), ...free(pagesB)];
  // Beberapa halaman yang sama ikut dibaca: dari situ terlihat kata mana yang hanya bawaan templatnya.
  const settled = rest.length ? pagesA.filter((p) => p.mate) : [];
  const samples = settled.filter((_, i) => i % Math.ceil(settled.length / 30) === 0);
  await prepare([...rest, ...samples]);
  const { similarity, isMoved } = createSimilarity([...rest, ...samples], thumbnail);

  /** Jalankan fn untuk setiap celah di antara dua pasangan yang berurutan. */
  const eachGap = (fn) => {
    const fixed = [...chain].sort((x, y) => x[0].index - y[0].index);
    let i = 0;
    let j = 0;
    for (const [a, b] of [...fixed, [{ index: pagesA.length }, { index: pagesB.length }]]) {
      fn(free(pagesA.slice(i, a.index)), free(pagesB.slice(j, b.index)));
      i = a.index + 1;
      j = b.index + 1;
    }
  };
  eachGap((left, right) => alignPages(left, right, similarity).forEach(([a, b]) => link(a, b)));

  // Yang tersisa di kedua sisi dan isinya hampir sama adalah halaman yang dipindah. Halaman kosong tidak punya
  // ciri, jadi tidak pernah dianggap dipindah.
  const distinct = (p) => p.words.length >= FEW_WORDS || thumbnail(p)?.blank === false;
  const candidates = [];
  const restB = free(pagesB).filter(distinct);
  for (const a of restB.length ? free(pagesA).filter(distinct) : []) {
    for (const b of restB) if (isMoved(a, b)) candidates.push({ a, b, s: similarity(a, b) });
  }
  for (const { a, b } of candidates.sort((x, y) => y.s - x.s)) {
    if (a.mate || b.mate) continue;
    a.mate = b;
    b.mate = a;
    b.moved = true;
  }

  // Halaman yang ditulis ulang di tempatnya lebih berguna dilihat berdampingan daripada sebagai hapus + tambah.
  eachGap((left, right) => {
    if (left.length !== right.length) return;
    left.forEach((a, k) => {
      const b = right[k];
      const short = a.words.length < 20 && b.words.length < 20;
      if (short || similarity(a, b) >= 0.1 || (pagesA.length === 1 && pagesB.length === 1)) link(a, b);
    });
  });

  const out = [];
  let next = 0;
  const flushRemoved = (until) => {
    for (; next < until; next++) if (!pagesA[next].mate) out.push({ a: pagesA[next], b: null, moved: false });
  };
  for (const b of pagesB) {
    if (b.mate && !b.moved) flushRemoved(b.mate.index);
    out.push({ a: b.mate, b, moved: Boolean(b.moved) });
  }
  flushRemoved(pagesA.length);
  return out;
}

// ============================================================================
// 5. PERBEDAAN TEKS
// ============================================================================
const EDGE = 0.13; // daerah kop dan kaki halaman
const atEdge = (w) => w.y + w.h / 2 < EDGE || w.y + w.h / 2 > 1 - EDGE;
const maskDigits = (s) => s.replace(/\d+/g, '#');

/**
 * Tandai baris kop & kaki yang berulang: baris itu dibandingkan per halaman, tidak ikut mengalir bersama isi. Yang
 * berulang di satu dokumen juga berlaku untuk dokumen lainnya, supaya baris yang sama tidak masuk dua aliran.
 */
function markFurniture(documents) {
  const keys = new Set();
  const all = [];
  for (const pages of documents) {
    const seen = new Map();
    for (const page of pages) {
      const lines = new Map();
      for (const w of page.words) if (atEdge(w)) lines.set(w.line, [...(lines.get(w.line) || []), w]);
      for (const words of lines.values()) {
        const key = `${words[0].y < 0.5 ? 'atas' : 'bawah'} ${maskDigits(words.map((w) => w.key).join(' '))}`;
        const places = seen.get(key) || [];
        if (places.some((p) => p.page !== page && Math.abs(p.y - words[0].y) < 0.01)) keys.add(key);
        seen.set(key, [...places, { page, y: words[0].y }]);
        all.push({ key, words });
      }
    }
  }
  for (const { key, words } of all) for (const w of words) w.furniture = keys.has(key);
}

/** Cocokkan dua deret kata; kata yang cocok saling menunjuk lewat `match`. */
function matchWords(wordsA, wordsB) {
  const match = diffSequence(Int32Array.from(wordsA, (w) => w.id), Int32Array.from(wordsB, (w) => w.id));
  const runs = [];
  match.forEach((j, i) => {
    const last = runs[runs.length - 1];
    if (j < 0) return;
    if (last && last.i + last.size === i && last.j + last.size === j) last.size++;
    else runs.push({ i, j, size: 1 });
  });

  // Di kalimat yang ditulis ulang, satu kata sambung yang kebetulan sama memecah perubahan menjadi serpihan.
  let end = { i: 0, j: 0 };
  runs.forEach((run, k) => {
    const next = runs[k + 1] || { i: wordsA.length, j: wordsB.length };
    const stop = { i: run.i + run.size, j: run.j + run.size };
    const before = Math.max(run.i - end.i, run.j - end.j);
    const after = Math.max(next.i - stop.i, next.j - stop.j);
    const left = wordsA[run.i - 1];
    const right = wordsA[stop.i];
    const sameLine = left && right && left.page === right.page && left.line === right.line;
    if (run.size <= 2 && sameLine && Math.min(before, after) >= 2 * run.size) {
      for (let i = run.i; i < stop.i; i++) match[i] = -1;
    } else end = stop;
  });
  match.forEach((j, i) => {
    if (j < 0) return;
    wordsA[i].match = wordsB[j];
    wordsB[j].match = wordsA[i];
  });
}

/** Kata yang tidak cocok menurut urutan, tetapi ada di tempat yang sama: hanya urutan penyimpanannya yang berbeda. */
function matchByPlace(pageA, pageB) {
  const grid = new Map();
  const cell = (w, dx, dy) => `${w.id}|${Math.round(w.x * 60) + dx}|${Math.round(w.y * 60) + dy}`;
  for (const w of pageB.words) if (!w.match) grid.set(cell(w, 0, 0), [...(grid.get(cell(w, 0, 0)) || []), w]);
  if (!grid.size) return;
  for (const w of pageA.words) {
    if (w.match) continue;
    let found = null;
    for (let dx = -1; dx <= 1 && !found; dx++) {
      for (let dy = -1; dy <= 1 && !found; dy++) {
        found = grid.get(cell(w, dx, dy))?.find((o) => !o.match && Math.abs(o.x - w.x) < 0.012 && Math.abs(o.y - w.y) < 0.009);
      }
    }
    if (!found) continue;
    w.match = found;
    found.match = w;
    w.byPlace = found.byPlace = true;
  }
}

function normRect([x0, y0, x1, y1]) {
  const [l, t, r, b] = [x0, y0, x1, y1].map((v) => clamp(v, 0, 1));
  return { xNorm: round5(l), yNorm: round5(t), wNorm: round5(r - l), hNorm: round5(b - t) };
}

/** Satu kotak per baris, dalam koordinat norm. */
function wordRects(words) {
  const lines = new Map();
  for (const w of words) {
    const r = lines.get(w.line) || [1, 1, 0, 0];
    lines.set(w.line, [Math.min(r[0], w.x), Math.min(r[1], w.y), Math.max(r[2], w.x + w.w), Math.max(r[3], w.y + w.h)]);
  }
  return [...lines.values()].map(normRect);
}

const wordsText = (words) => words.map((w, i) => w.t + (i < words.length - 1 && !w.joined ? ' ' : '')).join('');

/** Isi yang sama dengan pemenggalan atau spasi berbeda: "perusa-" + "haan" = "perusahaan". */
function sameIgnoringBreaks(a, b) {
  const glue = (words, dropHyphen) => words.map((w, i) => (dropHyphen && words[i + 1] && words[i + 1].line !== w.line ? w.key.replace(/[-‐]$/, '') : w.key)).join('');
  return [false, true].some((x) => [false, true].some((y) => glue(a, x) === glue(b, y)));
}

/**
 * "Halaman 3 dari 9" → "Halaman 4 dari 10" karena ada halaman yang disisipkan, bukan karena tulisannya diubah. Baris
 * seperti itu dianggap cocok. Mengembalikan true bila ada yang bergeser.
 */
function matchPageNumbers(pageA, pageB, countA, countB) {
  const edgeLines = (page) => {
    const lines = new Map();
    for (const w of page.words) if (atEdge(w)) lines.set(w.line, [...(lines.get(w.line) || []), w]);
    return [...lines.values()].filter((words) => words.some((w) => /\d/.test(w.key)));
  };
  const textOf = (words) => words.map((w) => w.key).join(' ');
  const numbers = (text) => (text.match(/\d+/g) || []).map(Number);
  const rest = edgeLines(pageB);
  let found = false;
  for (const line of edgeLines(pageA)) {
    const old = textOf(line);
    const at = rest.findIndex((words) => {
      const now = textOf(words);
      if (words.length !== line.length || now === old || maskDigits(now) !== maskDigits(old) || Math.abs(words[0].y - line[0].y) > 0.02) return false;
      const after = numbers(now);
      const parts = old.split(/\d+/);
      return numbers(old).every((x, k) => x === after[k] || x - pageA.index === after[k] - pageB.index || (x === countA && after[k] === countB && /(dari|of|from|\/)\s*$/i.test(parts[k])));
    });
    if (at < 0) continue;
    rest.splice(at, 1)[0].forEach((w, k) => {
      w.match = line[k];
      line[k].match = w;
      w.renumbered = line[k].renumbered = w.key !== line[k].key;
    });
    found = true;
  }
  return found;
}

/**
 * Baris yang ekornya diganti lalu diikuti baris-baris yang dihapus atau ditambah adalah dua perubahan:
 * "tentang [upah → gaji]" dan "[Denda dua persen]".
 */
function splitAtLineEnd({ a, b }) {
  if (!a.length || !b.length) return [{ a, b }];
  const closesLine = (words) => {
    const last = words[words.length - 1];
    return last.page.words[last.pos + 1]?.line !== last.line;
  };
  const continuesLine = (words) => words[0].page.words[words[0].pos - 1]?.line === words[0].line;
  if (![a, b].every((words) => closesLine(words) && continuesLine(words) && words.every((w) => w.page === words[0].page))) return [{ a, b }];
  const part = (words, first) => words.filter((w) => (w.line === words[0].line) === first);
  return [
    { a: part(a, true), b: part(b, true) },
    { a: part(a, false), b: part(b, false) },
  ].filter((h) => h.a.length || h.b.length);
}

/**
 * Kumpulkan kata yang tidak cocok menjadi perubahan. Satu potong yang melintasi halaman dipecah, supaya setiap
 * perubahan bisa ditunjuk di halamannya. `report(pageA, pageB, kataA, kataB)` dipanggil untuk setiap perubahan.
 */
function collectChanges(wordsA, wordsB, { ignoreWhitespace }, report) {
  const hunks = [{ a: [], b: [] }];
  const place = new Map(wordsB.map((w, k) => [w, k]));
  let j = 0;
  const takeB = (until) => {
    for (; j < until; j++) if (!wordsB[j].match) hunks[hunks.length - 1].b.push(wordsB[j]);
  };
  for (const a of wordsA) {
    if (!a.match) hunks[hunks.length - 1].a.push(a);
    else if (!a.byPlace) {
      takeB(place.get(a.match));
      j++;
      hunks.push({ a: [], b: [] });
    }
  }
  takeB(wordsB.length);

  const byPage = (words) => {
    const groups = new Map();
    for (const w of words) groups.set(w.page, [...(groups.get(w.page) || []), w]);
    return groups;
  };
  const same = ({ a, b }) => ignoreWhitespace && a.length && b.length && sameIgnoringBreaks(a, b);
  for (const { a, b } of hunks.filter((h) => !same(h)).flatMap(splitAtLineEnd)) {
    const groupsB = byPage(b);
    // Halaman tanpa pasangan sudah dilaporkan sebagai halaman baru atau dihapus.
    for (const [page, words] of byPage(a)) {
      if (!page.mate) continue;
      report(page, page.mate, words, groupsB.get(page.mate) || []);
      groupsB.delete(page.mate);
    }
    for (const [page, words] of groupsB) if (page.mate) report(page.mate, page, [], words);
  }
}

/** Isi `changes` setiap pasangan dengan perubahan teksnya. Mengembalikan halaman B yang nomornya hanya bergeser. */
function diffTexts(pairs, countA, countB, options) {
  const pairOf = new Map(pairs.map((p) => [p.b, p]));
  const shifted = new Set();
  const report = (pageA, pageB, a, b) => {
    // Letaknya menurut urutan baca halaman baru; untuk teks yang dihapus, sesudah kata terakhir yang masih ada.
    let after = null;
    for (let k = b.length ? -1 : a[0].pos - 1; k >= 0 && !after; k--) if (pageA.words[k].match?.page === pageB) after = pageA.words[k].match;
    pairOf.get(pageB).changes.push({
      kind: a.length && b.length ? 'replaced' : a.length ? 'removed' : 'added',
      textA: wordsText(a),
      textB: wordsText(b),
      rectsA: wordRects(a),
      rectsB: wordRects(b),
      anglesB: [...new Map(b.map((w) => [w.line, w.angle])).values()],
      order: b.length ? b[0].rank : after ? after.rank + 0.5 : -0.5,
      after,
      context: a.length ? wordsText(pageA.words.slice(Math.max(0, a[0].pos - 4), a[0].pos)) : '',
      linesA: [...new Set(a.map((w) => w.line))],
      linesB: [...new Set(b.map((w) => w.line))],
    });
  };

  const run = (listA, listB) => {
    markFurniture([listA, listB]);
    const paired = listA.filter((p) => p.mate);
    for (const a of paired) if (matchPageNumbers(a, a.mate, countA, countB)) shifted.add(a.mate.index);
    const pick = (page, furniture) => page.words.filter((w) => !w.match && Boolean(w.furniture) === furniture);
    const streams = paired.map((a) => [pick(a, true), pick(a.mate, true)]);
    streams.push([listA.flatMap((p) => pick(p, false)), listB.flatMap((p) => pick(p, false))]);
    for (const [a, b] of streams) matchWords(a, b);
    for (const a of paired) matchByPlace(a, a.mate);
    for (const [a, b] of streams) collectChanges(a, b, options, report);
  };

  // Halaman yang dipindah dibandingkan sendiri; selebihnya satu aliran di antara halaman-halaman yang sama persis.
  let [listA, listB] = [[], []];
  for (const p of [...pairs, { same: true }]) {
    if (p.moved && !p.same && !p.imageOnly) run([p.a], [p.b]);
    if (p.moved || p.imageOnly) continue;
    if (p.same) {
      run(listA, listB);
      [listA, listB] = [[], []];
      continue;
    }
    if (p.a) listA.push(p.a);
    if (p.b) listB.push(p.b);
  }
  return shifted;
}

// ============================================================================
// 6. PERBEDAAN TAMPILAN
// ============================================================================
/** Gambar halaman dalam piksel RGB; beberapa terakhir disimpan karena halaman tetangga ikut diperiksa. */
function createRasterizer(mupdf, documents, { comments = true } = {}) {
  const cache = new Map();
  return (side, index, scale) => {
    const key = `${side}|${index}|${scale.toFixed(4)}`;
    let raster = cache.get(key);
    if (!raster) {
      let page = null;
      let px = null;
      try {
        page = documents[side].loadPage(index);
        px = core.pagePixmap(mupdf, page, mupdf.Matrix.scale(scale, scale), mupdf.ColorSpace.DeviceRGB, { annotations: comments });
        const [w, h, stride] = [px.getWidth(), px.getHeight(), px.getStride()];
        raster = { w, h, stride, data: px.getPixels().slice() };
      } finally {
        destroyQuietly(px, page);
      }
    }
    cache.delete(key);
    cache.set(key, raster);
    if (cache.size > 8) cache.delete(cache.keys().next().value);
    return raster;
  };
}

function sameInk(p, x, y, q, qx, qy) {
  for (let c = 0; c < 3; c++) {
    let difference = 0;
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        const at = (r, xx, yy) => (xx < 0 || yy < 0 || xx >= r.w || yy >= r.h ? 255 : r.data[yy * r.stride + xx * 3 + c]);
        difference += at(p, x + dx, y + dy) - at(q, qx + dx, qy + dy);
      }
    }
    if (Math.abs(difference) > 9 * 20) return false;
  }
  return true;
}

/**
 * Beda warna terkecil antara piksel (x, y) di p dan 3×3 piksel di sekitar (qx, qy) di q, sehingga geseran di bawah satu
 * piksel dan penghalusan tepi huruf tidak terhitung. Berhenti begitu `enough` tercapai. Di luar halaman dianggap putih.
 * Garis tipis yang jatuh di antara dua baris piksel tampak lebih pucat tetapi dua kali lebih tebal; rata-ratanya sama.
 */
function nearestDelta(p, x, y, q, qx, qy, enough) {
  const i = y * p.stride + x * 3;
  const r = p.data[i];
  const g = p.data[i + 1];
  const b = p.data[i + 2];
  let best = 255;
  for (let yy = qy - 1; yy <= qy + 1; yy++) {
    for (let xx = qx - 1; xx <= qx + 1; xx++) {
      let d;
      if (xx < 0 || yy < 0 || xx >= q.w || yy >= q.h) d = 255 - Math.min(r, g, b);
      else {
        const k = yy * q.stride + xx * 3;
        d = Math.max(Math.abs(r - q.data[k]), Math.abs(g - q.data[k + 1]), Math.abs(b - q.data[k + 2]));
      }
      if (d < best) best = d;
      if (best <= enough) return best;
    }
  }
  return best > 28 && sameInk(p, x, y, q, qx, qy) ? 0 : best;
}

/**
 * Petak yang tampilannya berubah dan tidak dijelaskan oleh perubahan teks atau pergeseran isi.
 *
 * `shifts` per sisi: ke mana isi di sekitarnya berpindah menurut kata-katanya. Gambar atau garis yang ikut bergeser
 * bersama teksnya ketemu lagi di sana, jadi bukan perubahan.
 */
function findVisualTiles(A, B, { masks, shifts, tolerance }) {
  const W = Math.max(A.w, B.w);
  const H = Math.max(A.h, B.h);
  const cols = Math.ceil(W / TILE);
  const rows = Math.ceil(H / TILE);
  const masked = new Uint8Array(W * H);
  for (const [x0, y0, x1, y1] of masks) {
    const [l, r] = [clamp(x0, 0, W), clamp(x1, 0, W)];
    for (let y = Math.max(0, y0); y < Math.min(H, y1); y++) masked.fill(1, y * W + l, y * W + r);
  }

  const strong = new Uint8Array(cols * rows); // piksel yang jelas berbeda per petak
  const faint = new Uint8Array(cols * rows); // termasuk arsiran tipis, yang baru berarti bila memenuhi petaknya
  let raw = 0;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const inA = x < A.w && y < A.h;
      const inB = x < B.w && y < B.h;
      const i = y * A.stride + x * 3;
      const j = y * B.stride + x * 3;
      let delta = 0;
      for (let c = 0; c < 3; c++) delta += Math.abs((inA ? A.data[i + c] : 255) - (inB ? B.data[j + c] : 255));
      if (delta < 10) continue;
      if (delta > 36) raw++;
      if (masked[y * W + x]) continue;
      const near = Math.max(inA ? nearestDelta(A, x, y, B, x, y, 5) : 0, inB ? nearestDelta(B, x, y, A, x, y, 5) : 0);
      if (near <= 5) continue;
      const t = Math.floor(y / TILE) * cols + Math.floor(x / TILE);
      faint[t]++;
      if (near > tolerance) strong[t]++;
    }
  }

  /** Semua piksel bertinta di petak ini masih ada: di tempatnya, atau seluruhnya di satu geseran yang sama. */
  const isKept = (p, q, list, tx, ty, limit) => {
    const ink = [];
    for (let y = ty * TILE; y < Math.min(p.h, (ty + 1) * TILE); y++) {
      for (let x = tx * TILE; x < Math.min(p.w, (tx + 1) * TILE); x++) {
        const i = y * p.stride + x * 3;
        if (masked[y * W + x] || Math.min(p.data[i], p.data[i + 1], p.data[i + 2]) > 250) continue;
        if (nearestDelta(p, x, y, q, x, y, limit) > limit) ink.push([x, y]);
      }
    }
    return !ink.length || list.some(({ raster, dx, dy }) => ink.filter(([x, y]) => nearestDelta(p, x, y, raster, x + dx, y + dy, limit) > limit).length <= 2);
  };
  const tiles = new Uint8Array(cols * rows); // bobot petak yang berubah
  for (let t = 0; t < tiles.length; t++) {
    const tinted = faint[t] >= FAINT_TILE;
    if (!strong[t] && !tinted) continue;
    const [tx, ty] = [t % cols, Math.floor(t / cols)];
    const limit = strong[t] ? tolerance : 5;
    if (!isKept(A, B, shifts.a, tx, ty, limit) || !isKept(B, A, shifts.b, tx, ty, limit)) tiles[t] = tinted ? faint[t] : strong[t];
  }
  return { tiles, cols, rows, percent: (raw / Math.max(1, W * H)) * 100 };
}

/** Petak yang berdekatan menjadi satu daerah [x0,y0,x1,y1] piksel. Bila serpihannya terlalu banyak, jaraknya dilonggarkan. */
function groupTiles({ tiles, cols, rows }, minPixels) {
  for (let reach = 2; ; reach *= 2) {
    const regions = [];
    const seen = new Uint8Array(tiles.length);
    for (let start = 0; start < tiles.length; start++) {
      if (!tiles[start] || seen[start]) continue;
      const box = [cols, rows, 0, 0];
      let pixels = 0;
      const queue = [start];
      seen[start] = 1;
      while (queue.length) {
        const t = queue.pop();
        const [tx, ty] = [t % cols, Math.floor(t / cols)];
        pixels += tiles[t];
        box[0] = Math.min(box[0], tx);
        box[1] = Math.min(box[1], ty);
        box[2] = Math.max(box[2], tx + 1);
        box[3] = Math.max(box[3], ty + 1);
        for (let yy = Math.max(0, ty - reach); yy <= Math.min(rows - 1, ty + reach); yy++) {
          for (let xx = Math.max(0, tx - reach); xx <= Math.min(cols - 1, tx + reach); xx++) {
            const u = yy * cols + xx;
            if (!tiles[u] || seen[u]) continue;
            seen[u] = 1;
            queue.push(u);
          }
        }
      }
      if (pixels >= minPixels) regions.push(box.map((v) => v * TILE));
    }
    if (regions.length <= 40 || reach >= 32) return regions;
  }
}

/** Tempat di urutan baca: perubahan yang bukan teks berdiri di dekat kata yang paling dekat dengannya di halaman. */
function orderAt(page, x, y) {
  let near = null;
  for (const w of page.words) {
    const d = Math.hypot(w.x + w.w / 2 - x, (w.y + w.h / 2 - y) * 2);
    if (!near || d < near.d) near = { d, w };
  }
  return near ? near.w.rank + (near.w.y > y ? -0.4 : 0.6) : y;
}

/** Perubahan gambar & garis satu pasang halaman: {percent, changes}. */
function compareLooks({ a, b, imageOnly }, raster) {
  const scale = Math.min(DPI / 72, Math.sqrt(6e6 / Math.max(a.width * a.height, b.width * b.height)));
  const A = raster('a', a.index, scale);
  const B = raster('b', b.index, scale);

  const masks = [];
  const shiftsOf = (page, mate, side) => {
    const votes = new Map();
    for (const w of imageOnly ? [] : page.words) {
      const m = w.match;
      const dx = m ? (m.x * m.page.width - w.x * page.width) * scale : 0;
      const dy = m ? (m.y * m.page.height - w.y * page.height) * scale : 0;
      const moved = m && (m.page !== mate || Math.abs(dx) > 0.8 || Math.abs(dy) > 0.8);
      if (moved && !w.renumbered) {
        const key = [m.page.index, Math.round(dx), Math.round(dy)].join('|');
        votes.set(key, (votes.get(key) || 0) + 1);
      } else if (m && !w.renumbered) continue;
      // Tulisan yang berubah atau bergeser sudah dibandingkan sebagai teks.
      masks.push([Math.floor(w.x * page.width * scale) - 3, Math.floor(w.y * page.height * scale) - 3, Math.ceil((w.x + w.w) * page.width * scale) + 3, Math.ceil((w.y + w.h) * page.height * scale) + 3]);
    }
    const list = [...votes].sort((x, y) => y[1] - x[1]).slice(0, 12).map(([key]) => key.split('|').map(Number));
    const pages = new Set([...new Set(list.map(([index]) => index))].slice(0, 3));
    return list.filter(([index]) => pages.has(index)).map(([index, dx, dy]) => ({ raster: raster(side === 'a' ? 'b' : 'a', index, scale), dx, dy }));
  };
  const shifts = { a: shiftsOf(a, b, 'a'), b: shiftsOf(b, a, 'b') };
  const scanned = imageOnly || !a.words.length || !b.words.length; // derau pemindai & JPEG
  const found = findVisualTiles(A, B, { masks, shifts, tolerance: scanned ? 48 : 28 });

  return {
    percent: found.percent,
    changes: groupTiles(found, scanned ? 12 : 4).map((r) => {
      const on = (page) => [normRect([r[0] / scale / page.width, r[1] / scale / page.height, r[2] / scale / page.width, r[3] / scale / page.height])].filter((q) => q.wNorm && q.hNorm);
      return { kind: 'visual', textA: '', textB: '', rectsA: on(a), rectsB: on(b), order: orderAt(b, (r[0] + r[2]) / 2 / scale / b.width, (r[1] + r[3]) / 2 / scale / b.height) };
    }),
  };
}

// ============================================================================
// 7. ISI KOMENTAR
// ============================================================================
const overlaps = (r, q) => r.xNorm < q.xNorm + q.wNorm && q.xNorm < r.xNorm + r.wNorm && r.yNorm < q.yNorm + q.hNorm && q.yNorm < r.yNorm + r.hNorm;

/** Komentar yang bertulisan, masing-masing beserta balasannya. Bentuknya sendiri sudah terlihat di gambar halaman. */
function readComments(mupdf, pdfDoc, index, options) {
  const line = (author, text) => (text.trim() ? `${author ? `${author}: ` : ''}${text.trim()}` : '');
  return listAnnotations(mupdf, pdfDoc, index)
    .filter((c) => !c.hidden)
    .map((c) => {
      const text = [line('', c.contents), ...c.replies.map((r) => line(r.author, r.contents))].filter(Boolean).join('\n');
      const key = text.split(/\s+/).map((w) => wordKey(w, options)).filter(Boolean).join(' ');
      return { id: c.id, type: c.type, text, key, rect: normRect([c.xNorm, c.yNorm, c.xNorm + c.wNorm, c.yNorm + c.hNorm]) };
    })
    .filter((c) => c.text);
}

/** Komentar yang ditambah, dihapus, atau berubah isinya pada satu pasang halaman. */
function compareComments({ b }, listA, listB) {
  const [left, right, paired] = [new Set(listA), new Set(listB), []];
  const center = ({ rect: r }) => [r.xNorm + r.wNorm / 2, r.yNorm + r.hNorm / 2];
  const distance = (x, y) => Math.hypot(center(x)[0] - center(y)[0], center(x)[1] - center(y)[1]);
  const match = (test) => {
    for (const x of left) {
      const [mate] = [...right].filter((y) => test(x, y)).sort((y, z) => distance(x, y) - distance(x, z));
      if (!mate) continue;
      left.delete(x);
      right.delete(mate);
      paired.push([x, mate]);
    }
  };
  match((x, y) => x.key === y.key);
  match((x, y) => x.type === y.type && (x.id === y.id || overlaps(x.rect, y.rect)));
  return [...paired.filter(([x, y]) => x.key !== y.key), ...[...left].map((x) => [x, null]), ...[...right].map((y) => [null, y])].map(([x, y]) => ({
    kind: 'comment',
    textA: x ? x.text : '',
    textB: y ? y.text : '',
    rectsA: x ? [x.rect] : [],
    rectsB: y ? [y.rect] : [],
    order: orderAt(b, ...center(y || x)),
  }));
}

// ============================================================================
// 8. GAMBAR HALAMAN & LAPORAN
// ============================================================================
function pageImage(mupdf, pdfDoc, info, scale, format = 'jpeg') {
  let page = null;
  let px = null;
  try {
    page = pdfDoc.loadPage(info.index);
    px = core.pagePixmap(mupdf, page, mupdf.Matrix.scale(scale, scale), mupdf.ColorSpace.DeviceRGB);
    const bytes = format === 'png' ? px.asPNG() : px.asJPEG(78);
    return `data:image/${format};base64,${Buffer.from(bytes).toString('base64')}`;
  } finally {
    destroyQuietly(px, page);
  }
}

/** Halaman baru yang dipucatkan dengan piksel berbeda berwarna merah (dipakai tampilan lama). */
function differenceImage(mupdf, pair, raster) {
  const scale = Math.min(1.1, 560 / Math.max(pair.a.width, pair.a.height, pair.b.width, pair.b.height));
  const A = raster('a', pair.a.index, scale);
  const B = raster('b', pair.b.index, scale);
  const [w, h] = [Math.max(A.w, B.w), Math.max(A.h, B.h)];
  const px = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, w, h], false);
  try {
    const stride = px.getStride();
    const out = px.getPixels();
    const at = (r, x, y, c) => (x < r.w && y < r.h ? r.data[y * r.stride + x * 3 + c] : 255);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const old = [0, 1, 2].map((c) => at(A, x, y, c));
        const now = [0, 1, 2].map((c) => at(B, x, y, c));
        const changed = sum(old.map((v, c) => Math.abs(v - now[c]))) > 36;
        const soft = Math.min(255, Math.round((0.299 * now[0] + 0.587 * now[1] + 0.114 * now[2]) * 0.45 + 140));
        out.set(changed ? [225, 29, 72] : [soft, soft, soft], y * stride + x * 3);
      }
    }
    return `data:image/png;base64,${Buffer.from(px.asPNG()).toString('base64')}`;
  } finally {
    destroyQuietly(px);
  }
}

const KIND_LABEL = { added: 'Ditambah', removed: 'Dihapus', replaced: 'Diganti', visual: 'Tampilan', comment: 'Komentar' };
const pairTitle = ({ a, b }) => (!a ? `Halaman ${b.index + 1} baru` : !b ? `Halaman ${a.index + 1} dihapus` : a.index === b.index ? `Halaman ${a.index + 1}` : `Halaman ${a.index + 1} lama, halaman ${b.index + 1} baru`);
const STATUS_LABEL = { added: 'Halaman ini tidak ada di dokumen lama', removed: 'Halaman ini tidak ada lagi di dokumen baru', moved: 'Halaman dipindah' };

const REPORT_STYLE = `
*{box-sizing:border-box}body{font:14px/1.5 'Segoe UI',Arial,sans-serif;color:#1c2430;background:#f2f4f7;margin:0;padding:24px}
main{max-width:1400px;margin:auto}header,section{background:#fff;border:1px solid #d9dee6;border-radius:6px;padding:18px 22px;margin-bottom:18px}
h1{font-size:21px;margin:0 0 10px}h2{font-size:16px;margin:0 0 10px}h2 small{font-weight:400;color:#5b6677;margin-left:8px}
table{border-collapse:collapse}td,th{text-align:left;vertical-align:top;padding:3px 16px 3px 0;overflow-wrap:anywhere}th{font-weight:600;white-space:nowrap}
.pair{display:flex;gap:16px;align-items:flex-start}figure{flex:1 1 0;min-width:0;margin:0}figcaption{font-weight:600;margin-bottom:4px}
.sheet{position:relative;display:inline-block;border:1px solid #c3cad5;line-height:0;max-width:100%}.sheet img{max-width:100%}
.none{border:1px dashed #c3cad5;padding:40px 12px;text-align:center;color:#5b6677}
.m{position:absolute;mix-blend-mode:multiply}.m b{position:absolute;right:100%;top:0;font:600 9px/11px 'Segoe UI',Arial,sans-serif;padding:0 2px;color:#fff;background:#3c4656}
.added{background:#a9ebb9}.removed{background:#ffb9b4}.replaced{background:#ffe08a}.m.visual,.m.comment{background:none;border:2px solid #7a3fd1;mix-blend-mode:normal}.m.comment{border-color:#0f766e}
ol{list-style:none;margin:14px 0 0;padding:0}li{display:flex;gap:10px;padding:5px 0;border-top:1px solid #e8ebf0;overflow-wrap:anywhere;break-inside:avoid}
li>i{font-style:normal;min-width:28px;text-align:right;color:#5b6677}li>span:first-of-type{min-width:72px;text-align:center;border-radius:3px;align-self:flex-start}li>span.visual{background:#e2d5f7}li>span.comment{background:#cdeeea}li>div{white-space:pre-line}
del{background:#ffe3e1}ins{background:#dff7e5;text-decoration:none}.warn{color:#7a4a00}
@media print{@page{size:A4 landscape;margin:10mm}body{background:#fff;padding:0}header,section{border:0;padding:0;margin:0 0 8mm}section{break-before:page}
*{-webkit-print-color-adjust:exact;print-color-adjust:exact}.sheet img{max-height:148mm;max-width:100%;width:auto}h2{break-after:avoid}}`;

/** Laporan HTML mandiri: kedua halaman berdampingan, perubahan bernomor, siap dicetak. */
async function writeReport(mupdf, documents, pairs, context, targetPath) {
  const shown = pairs.filter((p) => p.status !== 'same');
  const dpi = shown.length > 150 ? 72 : shown.length > 60 ? 90 : 110;
  const { summary } = context;
  const parts = [];
  const row = (label, value) => `<tr><th>${label}</th><td>${value}</td></tr>`;
  const file = (name, count) => `${escapeHtml(name)} (${count} halaman)`;
  const totals = [
    [summary.textChanges, 'perubahan teks'],
    [summary.visualChanges, 'perubahan tampilan'],
    [summary.commentChanges, 'perubahan komentar'],
    [summary.added, 'halaman baru'],
    [summary.removed, 'halaman dihapus'],
    [summary.moved, 'halaman dipindah'],
  ].filter(([n]) => n).map(([n, label]) => `${n} ${label}`);
  const same = pairs.filter((p) => p.status === 'same').map((p) => p.b.index);
  parts.push(
    `<!doctype html><html lang="id"><head><meta charset="utf-8"><title>Perbandingan ${escapeHtml(context.nameB)}</title><style>${REPORT_STYLE}</style></head><body><main><header><h1>Laporan Perbandingan Dokumen</h1><table>`,
    row('Dokumen lama', file(context.nameA, context.countA)),
    row('Dokumen baru', file(context.nameB, context.countB)),
    row('Dibuat', escapeHtml(new Date().toLocaleString('id-ID', { dateStyle: 'long', timeStyle: 'short' }))),
    row('Hasil', totals.length ? totals.join(', ') : context.identical ? 'Tidak ada perbedaan' : 'Tidak ada perbedaan pada yang dibandingkan'),
    same.length ? row('Halaman sama', `${pageList(same)} (nomor di dokumen baru)`) : '',
    `</table>${context.warnings.map((w) => `<p class="warn">${escapeHtml(w)}</p>`).join('')}</header>`
  );

  const sheet = (pair, side, title) => {
    const info = pair[side];
    if (!info) return `<figure><figcaption>${title}</figcaption><div class="none">Tidak ada halaman pasangannya</div></figure>`;
    let image = '';
    try {
      image = `<img alt="" src="${pageImage(mupdf, documents[side], info, Math.min(dpi / 72, 1600 / Math.max(info.width, info.height)))}">`;
    } catch {
      return `<figure><figcaption>${title}, halaman ${info.index + 1}</figcaption><div class="none">Halaman tidak bisa ditampilkan</div></figure>`;
    }
    const marks = pair.changes.flatMap((c, n) =>
      c[side === 'a' ? 'rectsA' : 'rectsB'].map((r, k) => {
        const kind = c.kind === 'replaced' && side === 'a' ? 'removed' : c.kind === 'replaced' ? 'added' : c.kind;
        return `<span class="m ${kind}" style="left:${(r.xNorm * 100).toFixed(2)}%;top:${(r.yNorm * 100).toFixed(2)}%;width:${(r.wNorm * 100).toFixed(2)}%;height:${(r.hNorm * 100).toFixed(2)}%">${k ? '' : `<b>${n + 1}</b>`}</span>`;
      })
    );
    return `<figure><figcaption>${title}, halaman ${info.index + 1}</figcaption><div class="sheet">${image}${marks.join('')}</div></figure>`;
  };
  for (const pair of shown) {
    context.step(`Menyusun laporan, ${pairTitle(pair).toLowerCase()}`);
    await breathe();
    const note = [STATUS_LABEL[pair.status], pair.changes.length ? `${pair.changes.length} perubahan` : ''].filter(Boolean).join(', ');
    const items = pair.changes.map((c, n) => {
      const text =
        c.kind === 'visual'
          ? c.textA ? `${escapeHtml(c.textA)} menjadi ${escapeHtml(c.textB)}` : escapeHtml(c.note || 'Gambar, garis, atau warna berubah')
          : `${c.textA ? `<del>${escapeHtml(c.textA)}</del> ` : ''}${c.textB ? `<ins>${escapeHtml(c.textB)}</ins>` : ''}`;
      return `<li><i>${n + 1}</i><span class="${c.kind}">${KIND_LABEL[c.kind]}</span><div>${text}</div></li>`;
    });
    parts.push(`<section><h2>${pairTitle(pair)}<small>${note}</small></h2><div class="pair">${sheet(pair, 'a', 'Dokumen lama')}${sheet(pair, 'b', 'Dokumen baru')}</div>${items.length ? `<ol>${items.join('')}</ol>` : ''}</section>`);
  }
  parts.push('</main></body></html>');
  // Satu string untuk ratusan halaman bergambar melebihi batas panjang string Node.
  core.writeFileAtomically(targetPath, Buffer.concat(parts.map((s) => Buffer.from(s, 'utf8'))));
}

// ============================================================================
// 9. PDF BERTANDA
// ============================================================================
/** Tandai perubahan di salinan dokumen baru sebagai komentar sungguhan, lalu simpan. */
async function writeAnnotatedPdf(mupdf, pdfDoc, pairs, context, outputPath) {
  const now = new Date();
  const notes = new Map(); // halaman → catatan tingkat halaman
  const noteOn = (index, text) => notes.set(index, [...(notes.get(index) || []), text]);
  let lastIndex = 0;
  for (const p of pairs) {
    if (p.b) lastIndex = p.b.index;
    if (p.status === 'added') noteOn(p.b.index, 'Halaman baru: tidak ada di dokumen lama.');
    if (p.status === 'moved') noteOn(p.b.index, `Halaman dipindah: di dokumen lama ini halaman ${p.a.index + 1}.`);
    if (p.status === 'removed') {
      const text = wordsText(p.a.words);
      noteOn(lastIndex, `Halaman ${p.a.index + 1} dokumen lama dihapus.${text ? ` Isinya: ${shorten(text, 3000)}` : ''}`);
    }
  }

  for (let index = 0; index < context.countB; index++) {
    const pair = pairs.find((p) => p.b?.index === index);
    const pageNotes = notes.get(index) || [];
    if (!pair.changes.length && !pageNotes.length) continue;
    context.step(`Menandai halaman ${index + 1}`);
    await breathe();
    let page = null;
    try {
      page = pdfDoc.loadPage(index);
      const frame = core.getPageFrame(mupdf, page);
      const finish = (annot, text) => {
        annot.setContents(text);
        annot.setAuthor(ANNOT_AUTHOR);
        annot.setCreationDate(now);
        annot.setModificationDate(now);
        annot.update();
        destroyQuietly(annot);
      };
      const taken = [];
      const note = (xNorm, yNorm, text) => {
        // Catatan di tempat yang sama dijajarkan supaya semuanya bisa diklik.
        const size = 18;
        let [x, y] = frame.fitzPointFromNorm(xNorm, yNorm);
        x = clamp(x, frame.bounds[0], frame.bounds[2] - size);
        y = clamp(y, frame.bounds[1], frame.bounds[3] - size);
        while (taken.some((t) => Math.abs(t[0] - x) < size && Math.abs(t[1] - y) < size)) {
          y += size;
          if (y > frame.bounds[3] - size) [x, y] = [x - size, frame.bounds[1]];
          if (x < frame.bounds[0]) break;
        }
        taken.push([x, y]);
        const annot = page.createAnnotation('Text');
        annot.setRect([x, y, x + size, y + size]);
        annot.setIcon('Comment');
        annot.setColor([1, 0.45, 0.4]);
        finish(annot, text);
      };
      for (const text of pageNotes) note(0.01, 0.01, text);
      for (const c of pair.changes) {
        if (c.kind === 'removed') {
          // Di tepi halaman, sejajar barisnya: di atas tulisan ikonnya akan menutupi kata yang masih ada.
          note(1, (c.after || { y: c.rectsA[0].yNorm }).y, `Dihapus: ${c.textA}${c.context ? `\n(di dokumen lama sesudah "${c.context}")` : ''}`);
          continue;
        }
        if (c.kind === 'comment') {
          const [r] = c.rectsB.length ? c.rectsB : c.rectsA;
          const text = !c.textA ? 'Komentar di sini baru, tidak ada di dokumen lama.' : `${c.textB ? 'Isi komentar diubah. Sebelumnya' : 'Komentar dihapus'}: ${c.textA}`;
          note(r.xNorm + r.wNorm, r.yNorm, text);
          continue;
        }
        if (c.kind === 'visual') {
          const text = c.textA ? `Ukuran halaman ${c.textA} menjadi ${c.textB}.` : c.note || 'Gambar, garis, atau warna berubah.';
          if (c.textA || !c.rectsB.length) {
            note(0.01, 0.01, text);
            continue;
          }
          const annot = page.createAnnotation('Square');
          annot.setRect(frame.fitzRectFromNorm(c.rectsB[0]));
          annot.setColor([0.48, 0.25, 0.82]);
          annot.setBorderWidth(1.5);
          finish(annot, text);
          continue;
        }
        const annot = page.createAnnotation('Highlight');
        annot.setQuadPoints(
          c.rectsB.map((r, k) => {
            // Ujung sorotan melengkung menurut arah tulisannya, jadi sudutnya harus urut dari arah itu.
            const [x0, y0, x1, y1] = frame.fitzRectFromNorm(r);
            if (c.anglesB[k] === 90) return [x1, y0, x1, y1, x0, y0, x0, y1];
            if (c.anglesB[k] === -90) return [x0, y1, x0, y0, x1, y1, x1, y0];
            return [x0, y0, x1, y0, x0, y1, x1, y1];
          })
        );
        annot.setColor(c.kind === 'added' ? [0.6, 0.92, 0.68] : [1, 0.86, 0.45]);
        finish(annot, c.kind === 'added' ? 'Ditambahkan.' : `Diganti. Sebelumnya: ${c.textA}`);
      }
    } finally {
      destroyQuietly(page);
    }
  }
  return core.savePdfDocument(pdfDoc, { outputPath });
}

// ============================================================================
// 10. MEMBANDINGKAN
// ============================================================================
const millimeters = (p) => `${Math.round((p.width * 25.4) / 72)} × ${Math.round((p.height * 25.4) / 72)} mm`;
const WHOLE_PAGE = { xNorm: 0, yNorm: 0, wNorm: 1, hNorm: 1 };

function openSide(mupdf, filePath, password, label, side) {
  try {
    return core.openAuthenticatedPdf(mupdf, filePath, password, { fromDisk: true });
  } catch (err) {
    const name = filePath ? ` (${path.basename(filePath)})` : '';
    throw Object.assign(new Error(`${label}${name}: ${err.message}`), { code: err.code, side });
  }
}

/**
 * Bandingkan dokumen lama (A) dengan dokumen baru (B).
 *
 * options: ignoreCase, ignoreWhitespace (bawaan true), ignorePunctuation, visual (bawaan true),
 *          comments (bawaan true; false = halaman dibandingkan seolah tidak ada komentar),
 *          previews (gambar halaman di `pages`, untuk tampilan lama; bawaan hanya bila `options` tidak dikirim)
 */
async function comparePdfs(payload, onProgress) {
  const { filePathA, passwordA = '', filePathB, passwordB = '', exportReportPath = null, exportAnnotatedPath = null } = payload || {};
  const given = payload?.options || {};
  const options = {
    ignoreCase: Boolean(given.ignoreCase),
    ignorePunctuation: Boolean(given.ignorePunctuation),
    ignoreWhitespace: given.ignoreWhitespace !== false,
    visual: given.visual !== false,
    comments: given.comments !== false,
    previews: given.previews ?? !payload?.options,
  };
  const documents = {};
  try {
    const mupdf = await core.getMuPDF();
    documents.a = openSide(mupdf, filePathA, passwordA, 'Dokumen lama', 'A');
    documents.b = openSide(mupdf, filePathB, passwordB, 'Dokumen baru', 'B');
    const samePath = (x, y) => path.resolve(x).toLowerCase() === path.resolve(y).toLowerCase();
    for (const target of [exportReportPath, exportAnnotatedPath].filter(Boolean)) {
      if ([filePathA, filePathB].some((source) => samePath(source, target))) throw new Error('Hasil perbandingan tidak boleh menimpa dokumen yang dibandingkan. Pilih nama file lain.');
    }

    const countA = documents.a.countPages();
    const countB = documents.b.countPages();
    if (!countA || !countB) throw new Error(`${countA ? 'Dokumen baru' : 'Dokumen lama'} tidak punya halaman.`);
    const warnings = [];
    const total = countA + countB + 2 * Math.max(countA, countB);
    let current = 0;
    const tell = (stage, message) => onProgress?.({ current: Math.min(current, total - 1), total, stage, message });

    // --- Sidik jari ---
    const unreadable = { a: new Set(), b: new Set() };
    const withPage = (info, fn, fallback) => {
      let page = null;
      try {
        page = documents[info.side].loadPage(info.index);
        return fn(page);
      } catch (err) {
        if (core.isOutOfMemory(err) || /memory|RangeError/i.test(String(err))) throw err;
        unreadable[info.side].add(info.index);
        return fallback;
      } finally {
        destroyQuietly(page);
      }
    };
    const pages = { a: [], b: [] };
    for (const side of ['a', 'b']) {
      const hashOf = createHasher(documents[side], options);
      const count = side === 'a' ? countA : countB;
      for (let index = 0; index < count; index++) {
        const info = { side, index, width: 1, height: 1, hash: `${side}-${index}`, words: [], coverage: 0, mate: null };
        withPage(info, (page) => {
          const b = page.getBounds();
          Object.assign(info, { width: Math.max(1, b[2] - b[0]), height: Math.max(1, b[3] - b[1]) });
          info.hash = hashOf(page.getObject());
        });
        pages[side].push(info);
        current++;
        if (index % 8 === 0) {
          tell('read', `Membaca halaman ${index + 1} dari ${count} (dokumen ${side === 'a' ? 'lama' : 'baru'})`);
          await breathe();
        }
      }
    }

    // --- Pasangan halaman ---
    const ids = new Map();
    const intern = (key) => (ids.has(key) ? ids : ids.set(key, ids.size)).get(key);
    const prepare = async (list) => {
      for (let i = 0; i < list.length; i++) {
        const info = list[i];
        withPage(info, (page) => {
          info.words = readWords(page, info, options, intern);
          if (info.words.length < FEW_WORDS) info.coverage = imageCoverage(page);
        });
        if (i % 8) continue;
        tell('align', `Membaca teks halaman yang berbeda, ${i + 1} dari ${list.length}`);
        await breathe();
      }
    };
    const thumbnail = (info) => {
      if (info.thumb === undefined) info.thumb = withPage(info, (page) => renderThumbnail(mupdf, page), null);
      return info.thumb;
    };
    const pairs = await matchPages(pages.a, pages.b, prepare, thumbnail);
    for (const p of pairs) {
      p.changes = [];
      p.percent = p.a && p.b ? 0 : 100;
      p.same = Boolean(p.a && p.b && p.a.hash === p.b.hash);
      const scanAgainstText = (x, y) => !x.words.length && x.coverage >= 0.5 && y.words.length >= FEW_WORDS;
      p.imageOnly = Boolean(p.a && p.b && !p.same && (scanAgainstText(p.a, p.b) || scanAgainstText(p.b, p.a)));
    }

    // --- Teks ---
    tell('text', 'Membandingkan teks');
    await breathe();
    const shifted = diffTexts(pairs, countA, countB, options);

    // --- Tampilan ---
    const raster = createRasterizer(mupdf, documents, options);
    const uncommented = createRasterizer(mupdf, documents, { comments: false });
    const compared = pairs.filter((p) => p.a && p.b && !p.same);
    for (let i = 0; i < compared.length; i++) {
      const p = compared[i];
      current = countA + countB + Math.round(((i + 1) / compared.length) * Math.max(countA, countB));
      tell('visual', `Membandingkan ${pairTitle(p).toLowerCase()} (${i + 1} dari ${compared.length})`);
      await breathe();
      if (millimeters(p.a) !== millimeters(p.b)) {
        p.changes.push({ kind: 'visual', note: 'Ukuran halaman berubah', textA: millimeters(p.a), textB: millimeters(p.b), rectsA: [WHOLE_PAGE], rectsB: [WHOLE_PAGE], order: -1 });
      }
      try {
        const looks = options.visual ? compareLooks(p, raster) : { percent: 0, changes: [] };
        const notes = options.comments ? compareComments(p, ...['a', 'b'].map((side) => readComments(mupdf, documents[side], p[side].index, options))) : [];
        const touches = (x, y) => x.rectsB.some((r) => y.rectsB.some((q) => overlaps(r, q))) || x.rectsA.some((r) => y.rectsA.some((q) => overlaps(r, q)));
        const atNote = (c) => notes.some((n) => touches(c, n));
        if (looks.changes.some(atNote)) {
          // Ikon atau sorotan komentar yang sudah dilaporkan tidak dihitung lagi sebagai perubahan gambar; yang berubah di bawahnya tetap.
          const kept = looks.changes.filter((c) => !atNote(c));
          const beneath = compareLooks(p, uncommented).changes.filter((c) => !kept.some((k) => touches(k, c)));
          looks.changes = [...kept, ...beneath];
        }
        p.percent = looks.percent;
        p.changes.push(...looks.changes, ...notes);
      } catch (err) {
        if (core.isOutOfMemory(err) || /memory|RangeError/i.test(String(err))) throw err;
        unreadable.a.add(p.a.index);
        unreadable.b.add(p.b.index);
      }
      if (unreadable.a.has(p.a.index) || unreadable.b.has(p.b.index)) {
        // Tidak boleh tampak sama hanya karena tidak bisa diperiksa.
        p.changes.push({ kind: 'visual', note: 'Halaman tidak bisa dibaca seluruhnya, jadi belum tentu sama', textA: '', textB: '', rectsA: [WHOLE_PAGE], rectsB: [WHOLE_PAGE], order: -1 });
      }
    }
    current = countA + countB + Math.max(countA, countB);

    // --- Rangkuman ---
    Object.values(documents).forEach(core.confirmRead);
    let serial = 0;
    const summary = { same: 0, changed: 0, added: 0, removed: 0, moved: 0, textChanges: 0, visualChanges: 0, commentChanges: 0 };
    const isText = (c) => c.kind !== 'visual' && c.kind !== 'comment';
    for (const p of pairs) {
      p.changes.sort((x, y) => x.order - y.order);
      for (const c of p.changes) {
        c.id = `c${++serial}`;
        summary[isText(c) ? 'textChanges' : `${c.kind}Changes`]++;
      }
      p.status = !p.a ? 'added' : !p.b ? 'removed' : p.moved ? 'moved' : p.changes.length ? 'changed' : 'same';
      summary[p.status]++;
    }
    const identical = pairs.every((p) => p.status === 'same');

    const listed = (test) => compared.filter(test).map((p) => p.b.index);
    const scanText = listed((p) => p.imageOnly);
    const scans = listed((p) => !p.a.words.length && !p.b.words.length && Math.max(p.a.coverage, p.b.coverage) >= 0.5);
    const garbled = listed((p) => [p.a, p.b].some((s) => s.words.some((w) => w.t.includes('�'))));
    if (scanText.length) warnings.push(`Halaman ${pageList(scanText)}: salah satu dokumen hanya berisi gambar pindaian, jadi teksnya tidak bisa dibandingkan. Jalankan OCR pada dokumen itu dulu.`);
    if (scans.length) warnings.push(`Halaman ${pageList(scans)} adalah gambar pindaian tanpa teks, jadi hanya dibandingkan dari tampilannya. Jalankan OCR untuk membandingkan teksnya.`);
    if (garbled.length) warnings.push(`Halaman ${pageList(garbled)} memakai huruf tanpa peta karakter. Sebagian teksnya hanya bisa dibandingkan dari tampilannya.`);
    if (shifted.size) warnings.push(`Nomor halaman yang bergeser karena jumlah halaman berubah tidak dihitung sebagai perbedaan (halaman ${pageList([...shifted])}).`);
    if (!options.visual && compared.length) warnings.push('Gambar, garis, warna tulisan, dan isian formulir tidak dibandingkan karena pilihan itu dimatikan.');
    for (const [side, label] of [['a', 'lama'], ['b', 'baru']]) {
      if (unreadable[side].size) warnings.push(`Halaman ${pageList([...unreadable[side]])} di dokumen ${label} rusak atau tidak bisa digambar, jadi perbandingannya tidak lengkap.`);
    }

    // --- Bentuk lama, per baris teks ---
    const linesOf = (page) => {
      const lines = new Map();
      for (const w of page.words) lines.set(w.line, [...(lines.get(w.line) || []), w]);
      return [...lines.values()].map(wordsText);
    };
    let previews = options.previews ? LEGACY_IMAGE_PAGES : 0;
    const legacyPages = [];
    for (const p of pairs) {
      const text = p.changes.filter(isText);
      const entry = {
        pageNumber: (p.b || p.a).index + 1,
        hasChanges: p.status !== 'same',
        addedCount: p.a ? new Set(text.flatMap((c) => c.linesB)).size : linesOf(p.b).length,
        removedCount: p.b ? new Set(text.flatMap((c) => c.linesA)).size : linesOf(p.a).length,
        visualDiffPercent: +p.percent.toFixed(2),
        textDiff: (p.a && p.b
          ? text.flatMap((c) => [c.textA && { type: 'removed', text: c.textA }, c.textB && { type: 'added', text: c.textB }].filter(Boolean))
          : linesOf(p.a || p.b).map((line) => ({ type: p.b ? 'added' : 'removed', text: line }))
        ).slice(0, 120),
        imgADataUrl: null,
        imgBDataUrl: null,
        diffDataUrl: null,
      };
      if (previews > 0) {
        previews--;
        await breathe();
        const view = (side) => p[side] && withPage(p[side], () => pageImage(mupdf, documents[side], p[side], Math.min(1.1, 560 / Math.max(p[side].width, p[side].height)), 'png'), null);
        entry.imgADataUrl = view('a');
        entry.imgBDataUrl = view('b');
        if (entry.imgADataUrl && entry.imgBDataUrl) entry.diffDataUrl = differenceImage(mupdf, p, raster);
      }
      legacyPages.push(entry);
    }

    const result = {
      ok: true,
      identical,
      pageCountA: countA,
      pageCountB: countB,
      pairs: pairs.map((p) => ({
        indexA: p.a ? p.a.index : null,
        indexB: p.b ? p.b.index : null,
        status: p.status,
        changes: p.changes.map(({ id, kind, textA, textB, rectsA, rectsB, note }) => ({ id, kind, textA, textB, rectsA, rectsB, ...(note ? { note } : {}) })),
      })),
      summary,
      fileNameA: path.basename(filePathA),
      fileNameB: path.basename(filePathB),
      pagesA: countA,
      pagesB: countB,
      totalAdded: sum(legacyPages.map((p) => p.addedCount)),
      totalRemoved: sum(legacyPages.map((p) => p.removedCount)),
      visualChangedPages: legacyPages.filter((p) => p.visualDiffPercent > 0.01).length,
      pages: legacyPages,
      reportPath: null,
      annotatedPath: null,
    };

    // --- Keluaran ---
    const context = {
      summary,
      warnings,
      identical,
      countA,
      countB,
      nameA: result.fileNameA,
      nameB: result.fileNameB,
      step(message) {
        current = Math.min(current + 1, total - 1);
        tell('export', message);
      },
    };
    if (exportReportPath) {
      await writeReport(mupdf, documents, pairs, context, exportReportPath);
      Object.assign(result, { reportPath: exportReportPath, outputPath: exportReportPath, outputFileName: path.basename(exportReportPath), outputSize: fs.statSync(exportReportPath).size });
    }
    if (exportAnnotatedPath) {
      const { warnings: saved = [], outputPath, outputFileName, outputSize } = await writeAnnotatedPdf(mupdf, documents.b, pairs, context, exportAnnotatedPath);
      warnings.push(...saved);
      Object.assign(result, { annotatedPath: outputPath, outputPath, outputFileName, outputSize });
    }
    if (warnings.length) result.warnings = warnings;
    onProgress?.({ current: total, total, stage: 'done', message: 'Selesai' });
    return result;
  } catch (err) {
    const message = String(err?.message || err);
    // Kalimat dari mesin sendiri selalu berbahasa Indonesia; sisanya pesan teknis yang tidak berguna bagi pengguna.
    const known = err?.code === 'READ_FAILED' || /^(Dokumen|Hasil|"|Ruang)/.test(message);
    if (!known) core.reportError('pdf-compare-engine', err);
    if (core.isOutOfMemory(err) || /memory|allocation|RangeError|Invalid string length/i.test(message)) return { ok: false, code: 'OUT_OF_MEMORY', error: 'Memori tidak cukup untuk membandingkan kedua dokumen ini. Tutup dokumen lain, atau bagi dokumennya per beberapa ratus halaman.' };
    return { ...core.failure(known ? err : null, 'Gagal membandingkan kedua dokumen. Salah satunya mungkin rusak; coba perbaiki atau simpan ulang dokumen itu lalu ulangi.'), ...(err?.side ? { side: err.side } : {}) };
  } finally {
    destroyQuietly(documents.a, documents.b);
  }
}

module.exports = { comparePdfs };
