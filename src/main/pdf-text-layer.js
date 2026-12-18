// ============================================================================
// LAPISAN TEKS — posisi setiap kata & huruf sebuah halaman, dan pencarian di atasnya.
// Dipakai pembaca untuk memilih/menyalin teks, menyorot, membacakan, dan mencari.
// Semua koordinat ternormalisasi 0..1 dari kiri-atas halaman seperti yang ditampilkan.
// ============================================================================
const core = require('./pdf-core');

const round = (v) => Math.round(v * 1e5) / 1e5;

/**
 * Baris dan kata di sebuah halaman atau daftar tampilan.
 * @param {boolean} joined  semua huruf satu kata walau berjauhan (kolom formulir yang berkotak per huruf)
 */
function readLines(source, { joined = false } = {}) {
  const b = source.getBounds();
  const W = Math.max(1, b[2] - b[0]);
  const H = Math.max(1, b[3] - b[1]);
  const lines = [];
  let line = null;
  let word = null;

  const closeWord = (attached = false) => {
    if (!word) return;
    const span = word.end - word.start || 1;
    line.words.push({
      t: word.chars.join(''),
      x: round((word.x0 - b[0]) / W),
      y: round((word.y0 - b[1]) / H),
      w: round((word.x1 - word.x0) / W),
      h: round((word.y1 - word.y0) / H),
      s: Math.round(word.size * 100) / 100,
      c: word.edges.map((e) => Math.round(((e - word.start) / span) * 1000) / 1000),
      e: attached,
    });
    word = null;
  };
  const closeLine = () => {
    closeWord();
    if (line?.words.length) lines.push({ a: line.a, words: line.words });
    line = null;
  };

  const st = source.toStructuredText('preserve-whitespace');
  try {
    st.walk({
      beginLine(_bbox, _wmode, dir) {
        if (joined && line) return;
        line = { a: Math.round((Math.atan2(dir[1], dir[0]) * 180) / Math.PI), dir, words: [] };
      },
      onChar(c, _origin, _font, size, q) {
        if (!line) return;
        if (/\s/.test(c) || c === '​' || c === '﻿') {
          closeWord();
          return;
        }
        // Jarak awal & akhir huruf sepanjang arah baris (quad: kiri-atas, kanan-atas, kiri-bawah, kanan-bawah).
        const along = (x, y) => x * line.dir[0] + y * line.dir[1];
        const from = Math.min(along(q[0], q[1]), along(q[2], q[3]));
        const to = Math.max(along(q[0], q[1]), along(q[2], q[3]));
        const x0 = Math.min(q[0], q[2], q[4], q[6]);
        const y0 = Math.min(q[1], q[3], q[5], q[7]);
        const x1 = Math.max(q[0], q[2], q[4], q[6]);
        const y1 = Math.max(q[1], q[3], q[5], q[7]);
        if (word && !joined && Math.abs(from - word.end) > size * 0.6) closeWord();
        if (!word) word = { chars: [], edges: [from], start: from, end: to, x0, y0, x1, y1, size };
        else if (joined) word.edges[word.edges.length - 1] = (word.end + from) / 2; // batas kotak, bukan tepi huruf
        word.chars.push(c);
        word.end = Math.max(word.end, to);
        for (let k = 0; k < c.length; k++) word.edges.push(from + ((to - from) * (k + 1)) / c.length);
        word.x0 = Math.min(word.x0, x0);
        word.y0 = Math.min(word.y0, y0);
        word.x1 = Math.max(word.x1, x1);
        word.y1 = Math.max(word.y1, y1);
        word.size = Math.max(word.size, size);
      },
      endLine() {
        if (!joined) closeLine();
      },
    });
    closeLine();
  } finally {
    st.destroy();
  }
  return lines;
}

function layerOf(lines) {
  const text = [];
  const map = [];
  lines.forEach((l, li) => {
    l.words.forEach((w, wi) => {
      for (let ci = 0; ci < w.t.length; ci++) {
        text.push(w.t[ci]);
        map.push(li, wi, ci);
      }
      if (wi < l.words.length - 1) {
        text.push(' ');
        map.push(li, wi, w.t.length);
      }
    });
    text.push('\n');
    map.push(li, l.words.length - 1, l.words[l.words.length - 1].t.length);
  });
  return { lines, text: text.join(''), map: Int32Array.from(map) };
}

/**
 * Teks isi sebuah halaman.
 * @returns {{ lines: Array<{ a:number, words:Array<{t:string,x:number,y:number,w:number,h:number,s:number,c:number[],e:boolean}> }>,
 *            text:string, map:Int32Array }}
 *   a  = sudut baris (derajat, searah jarum jam)
 *   kata: t teks, x/y/w/h kotak pembungkus, s ukuran font (pt), c batas tiap huruf sepanjang baris (0..1),
 *         e true bila kata berikutnya menempel tanpa spasi
 *   text = teks halaman untuk pencarian; map[i*3..] = [baris, kata, huruf] untuk setiap karakter text
 */
const buildTextLayer = (page) => layerOf(readLines(page));

const COMB_FIELD = 1 << 24;
function isComb(widget) {
  const flags = widget.getObject().getInheritable('Ff');
  return widget.getFieldType() === 'text' && flags.isNumber() && Boolean(flags.asNumber() & COMB_FIELD);
}

/**
 * Teks yang terlihat di halaman tetapi bukan bagian isinya, jadi tidak ikut di buildTextLayer(): isian formulir,
 * kotak teks, dan stempel. Bentuk hasilnya sama.
 */
function buildOverlayLayer(mupdf, pdfDoc, pageIndex) {
  const annots = pdfDoc.findPage(pageIndex).get('Annots');
  const drawn = annots.isArray() && Array.from({ length: annots.length }, (_, i) => annots.get(i).get('Subtype')).some((type) => type.isName() && !['Link', 'Popup'].includes(type.asName()));
  if (!drawn) return layerOf([]);
  const page = pdfDoc.loadPage(pageIndex);
  const linesOf = (draw, options) => {
    const list = new mupdf.DisplayList(page.getBounds());
    const device = new mupdf.DisplayListDevice(list);
    try {
      draw(device, mupdf.Matrix.identity);
      device.close();
      return readLines(list, options);
    } finally {
      core.destroyQuietly(device, list);
    }
  };
  try {
    const unsigned = new Set(core.emptySignatures(page));
    const widgets = page.getWidgets().filter((w) => !unsigned.has(w));
    const combs = widgets.filter(isComb);
    return layerOf([
      ...linesOf((device, matrix) => {
        page.runPageAnnots(device, matrix);
        for (const w of widgets) if (!combs.includes(w)) w.run(device, matrix);
      }),
      ...combs.flatMap((w) => linesOf((device, matrix) => w.run(device, matrix), { joined: true })),
    ]);
  } finally {
    core.destroyQuietly(page);
  }
}

/** Kotak-kotak (per baris) yang menutupi karakter [start, end) dari `layer.text`. */
function rectsForRange(layer, start, end) {
  const perLine = new Map();
  for (let i = start; i < end; i++) {
    const li = layer.map[i * 3];
    const wi = layer.map[i * 3 + 1];
    const ci = layer.map[i * 3 + 2];
    const line = layer.lines[li];
    const w = line.words[wi];
    if (ci >= w.t.length) continue; // spasi & ganti baris
    const f0 = w.c[ci];
    const f1 = w.c[ci + 1];
    let r;
    if (line.a === 0) r = [w.x + w.w * f0, w.y, w.x + w.w * f1, w.y + w.h];
    else if (line.a === 90) r = [w.x, w.y + w.h * f0, w.x + w.w, w.y + w.h * f1];
    else if (Math.abs(line.a) === 180) r = [w.x + w.w * (1 - f1), w.y, w.x + w.w * (1 - f0), w.y + w.h];
    else if (line.a === -90) r = [w.x, w.y + w.h * (1 - f1), w.x + w.w, w.y + w.h * (1 - f0)];
    else r = [w.x, w.y, w.x + w.w, w.y + w.h];
    const box = perLine.get(li);
    if (!box) perLine.set(li, r);
    else {
      box[0] = Math.min(box[0], r[0]);
      box[1] = Math.min(box[1], r[1]);
      box[2] = Math.max(box[2], r[2]);
      box[3] = Math.max(box[3], r[3]);
    }
  }
  return [...perLine.values()].map(([x0, y0, x1, y1]) => ({ xNorm: round(x0), yNorm: round(y0), wNorm: round(x1 - x0), hNorm: round(y1 - y0) }));
}

const stripAccents = (ch) => {
  const base = ch.normalize('NFD').replace(/[̀-ͯ]/g, '');
  return base.length === ch.length ? base : ch;
};

/** Susun RegExp pencarian. Melempar Error berbahasa Indonesia bila pola regex pengguna salah. */
function buildSearchPattern(query, { caseSensitive = false, wholeWord = false, regex = false } = {}) {
  let source;
  if (regex) {
    source = query;
  } else {
    const tokens = [...query.trim()].map((ch) => (/\s/.test(ch) ? null : ch.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')));
    source = '';
    tokens.forEach((t, i) => {
      if (t === null) {
        if (tokens[i - 1] !== null) source += '\\s+';
        return;
      }
      source += t;
      // Kata yang dipenggal di akhir baris ("per-\nusahaan") tetap ditemukan.
      if (tokens.length >= 4 && i < tokens.length - 1 && tokens[i + 1] !== null) source += '(?:[-\\u00ad]\\n)?';
    });
  }
  if (wholeWord) source = `(?<![\\p{L}\\p{N}_])(?:${source})(?![\\p{L}\\p{N}_])`;
  try {
    return new RegExp(source, `g${caseSensitive ? '' : 'i'}u`);
  } catch {
    throw new Error('Pola regex tidak valid. Periksa tanda kurung dan karakter khusus.');
  }
}

/**
 * Cari di sebuah teks. `context` = jumlah huruf di kiri dan kanan temuan; `accept(start, end)` bisa menolak sebuah temuan.
 * @returns [{ start, end, before, text, after }]
 */
function findText(text, pattern, { ignoreAccents = true, limit = Infinity, context = 40, accept = null } = {}) {
  const hay = ignoreAccents ? [...text].map(stripAccents).join('') : text;
  const source = hay.length === text.length ? hay : text;
  const clean = (s) => s.replace(/\s+/g, ' ');
  const out = [];
  pattern.lastIndex = 0;
  let m;
  while (out.length < limit && (m = pattern.exec(source)) !== null) {
    if (m[0].length === 0) {
      pattern.lastIndex++;
      continue;
    }
    const start = m.index;
    const end = start + m[0].length;
    if (accept && !accept(start, end)) continue;
    out.push({ start, end, before: clean(text.slice(Math.max(0, start - context), start)), text: clean(text.slice(start, end)), after: clean(text.slice(end, end + context)) });
  }
  return out;
}

/** Cari di satu halaman. Mengembalikan [{ rects, before, text, after }]. */
function searchLayer(layer, pattern, options = {}) {
  const rects = [];
  const accept = (start, end) => {
    const list = rectsForRange(layer, start, end);
    if (list.length) rects.push(list);
    return list.length > 0;
  };
  return findText(layer.text, pattern, { ...options, accept }).map(({ before, text, after }, i) => ({ rects: rects[i], before, text, after }));
}

module.exports = { buildTextLayer, buildOverlayLayer, rectsForRange, buildSearchPattern, findText, searchLayer, stripAccents };
