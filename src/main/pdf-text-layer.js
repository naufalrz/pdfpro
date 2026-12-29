// ============================================================================
// LAPISAN TEKS — posisi setiap kata & huruf sebuah halaman, dan pencarian di atasnya.
// Dipakai pembaca untuk memilih/menyalin teks, menyorot, membacakan, dan mencari.
// Semua koordinat ternormalisasi 0..1 dari kiri-atas halaman seperti yang ditampilkan.
// ============================================================================
const core = require('./pdf-core');

const round = (v) => Math.round(v * 1e5) / 1e5;

const isSpace = (code) => (code < 0xa0 ? code === 32 || (code >= 9 && code <= 13) : /[\s\u200b]/.test(String.fromCharCode(code)));

/**
 * Lewati semua huruf sebuah halaman. Sama dengan walk() bawaan mupdf, tetapi angkanya diambil langsung dari memori MuPDF:
 * walk() membuat objek fon untuk setiap huruf, dan itu beberapa kali lebih lama daripada membaca halamannya sendiri.
 * Kotak huruf ada di q[k] sampai q[k + 7]: kiri-atas, kanan-atas, kiri-bawah, kanan-bawah.
 */
function eachLetter(st, { beginLine, letter, endLine }) {
  const raw = core.rawMuPDF();
  if (!raw) {
    st.walk({ beginLine: (_bbox, _wmode, dir) => beginLine(dir[0], dir[1]), onChar: (c, _origin, _font, size, q) => letter(c.charCodeAt(0), size, q, 0), endLine });
    return;
  }
  for (let block = raw._wasm_stext_page_get_first_block(st.pointer); block; block = raw._wasm_stext_block_get_next(block)) {
    if (raw._wasm_stext_block_get_type(block) !== 0) continue; // gambar dan garis
    for (let line = raw._wasm_stext_block_get_first_line(block); line; line = raw._wasm_stext_line_get_next(line)) {
      const dir = raw._wasm_stext_line_get_dir(line) >> 2;
      beginLine(raw.HEAPF32[dir], raw.HEAPF32[dir + 1]);
      for (let ch = raw._wasm_stext_line_get_first_char(line); ch; ch = raw._wasm_stext_char_get_next(ch)) {
        letter(raw._wasm_stext_char_get_c(ch) & 0xffff, raw._wasm_stext_char_get_size(ch), raw.HEAPF32, raw._wasm_stext_char_get_quad(ch) >> 2);
      }
      endLine();
    }
  }
}

const WORD = 8; // angka per kata di layer.words

/** Mengumpulkan huruf dari satu atau beberapa sumber (halaman atau daftar tampilan) menjadi satu lapisan teks. */
function layerBuilder() {
  const codes = [];
  const edges = [];
  const words = [];
  let lineCount = 0;

  /** @param {boolean} joined  semua huruf satu kata walau berjauhan (kolom formulir yang berkotak per huruf) */
  function read(source, { joined = false } = {}) {
    const b = source.getBounds();
    const W = Math.max(1, b[2] - b[0]);
    const H = Math.max(1, b[3] - b[1]);
    const share = (v) => Math.round(v * 1e5);
    let line = null;
    let word = null;

    const closeWord = () => {
      if (!word) return;
      const span = word.end - word.start || 1;
      for (const e of word.edges) edges.push(Math.round(((e - word.start) / span) * 1000));
      words.push(word.at, lineCount, line.angle, share((word.x0 - b[0]) / W), share((word.y0 - b[1]) / H), share((word.x1 - word.x0) / W), share((word.y1 - word.y0) / H), Math.round(word.size * 100));
      word = null;
    };
    const closeLine = () => {
      closeWord();
      if (line?.words) {
        codes.push(10);
        lineCount++;
      }
      line = null;
    };

    const st = source.toStructuredText('preserve-whitespace');
    try {
      eachLetter(st, {
        beginLine(dx, dy) {
          if (joined && line) return;
          line = { angle: Math.round((Math.atan2(dy, dx) * 180) / Math.PI), dx, dy, words: 0 };
        },
        letter(code, size, q, k) {
          if (isSpace(code)) {
            closeWord();
            return;
          }
          // Jarak awal & akhir huruf sepanjang arah baris.
          const left = q[k] * line.dx + q[k + 1] * line.dy;
          const right = q[k + 2] * line.dx + q[k + 3] * line.dy;
          const from = Math.min(left, right);
          const to = Math.max(left, right);
          if (word && !joined && Math.abs(from - word.end) > size * 0.6) closeWord();
          if (!word) {
            if (line.words++) codes.push(32);
            word = { at: codes.length, edges: [from], start: from, end: to, x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity, size };
          } else if (joined) word.edges[word.edges.length - 1] = (word.end + from) / 2; // batas kotak, bukan tepi huruf
          codes.push(code);
          word.edges.push(from + (to - from));
          word.end = Math.max(word.end, to);
          word.x0 = Math.min(word.x0, q[k], q[k + 2], q[k + 4], q[k + 6]);
          word.y0 = Math.min(word.y0, q[k + 1], q[k + 3], q[k + 5], q[k + 7]);
          word.x1 = Math.max(word.x1, q[k], q[k + 2], q[k + 4], q[k + 6]);
          word.y1 = Math.max(word.y1, q[k + 1], q[k + 3], q[k + 5], q[k + 7]);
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
  }

  function done() {
    let text = '';
    for (let i = 0; i < codes.length; i += 8192) text += String.fromCharCode(...codes.slice(i, i + 8192));
    return { text, edges: Float32Array.from(edges), words: Float32Array.from(words) };
  }
  return { read, done };
}

/**
 * Teks isi sebuah halaman beserta letaknya, dalam bentuk ringkas.
 * @returns {{ text:string, edges:Float32Array, words:Float32Array }}
 *   text  = teks halaman untuk pencarian: kata dipisah satu spasi, setiap baris ditutup ganti baris
 *   words = WORD angka per kata: [letak huruf pertamanya di text, nomor baris, sudut baris, x, y, lebar, tinggi, ukuran font];
 *           kotaknya dalam 1/100000 halaman dan ukuran fontnya dalam 1/100 pt
 *   edges = tepi awal setiap huruf text di dalam katanya, dalam 1/1000 panjang kata; di pemisah tertulis tepi akhir kata itu
 */
function readTextLayer(page) {
  const builder = layerBuilder();
  builder.read(page);
  return builder.done();
}

const wordCount = ({ words }) => words.length / WORD;
/** Letak pemisah sesudah kata ke-w, yaitu batas hurufnya di text. */
const wordEnd = ({ text, words }, w) => (w + 1 < words.length / WORD ? words[(w + 1) * WORD] : text.length) - 1;

/**
 * Baris dan kata untuk ditampilkan.
 * @returns {Array<{ a:number, words:Array<{t:string,x:number,y:number,w:number,h:number,s:number,c:number[],e:boolean}> }>}
 *   a  = sudut baris (derajat, searah jarum jam)
 *   kata: t teks, x/y/w/h kotak pembungkus, s ukuran font (pt), c batas tiap huruf sepanjang baris (0..1),
 *         e true bila kata berikutnya menempel tanpa spasi
 */
function linesOf(layer) {
  const lines = [];
  for (let i = 0; i < wordCount(layer); i++) {
    const [at, line, a, x, y, w, h, s] = layer.words.subarray(i * WORD, (i + 1) * WORD);
    const end = wordEnd(layer, i);
    lines[line] ||= { a, words: [] };
    lines[line].words.push({ t: layer.text.slice(at, end), x: x / 1e5, y: y / 1e5, w: w / 1e5, h: h / 1e5, s: s / 100, c: Array.from(layer.edges.subarray(at, end + 1), (e) => e / 1000), e: false });
  }
  return lines;
}

/**
 * MuPDF menelusuri induk tag sambil memanggil dirinya sendiri, dan tumpukannya kecil: mulai sekitar 90 tingkat ingatannya rusak
 * tanpa pesan apa pun, lalu dokumen yang sedang dibuka ikut hilang. Halaman web yang dicetak ke PDF bisa sedalam itu.
 */
const MAX_TAG_DEPTH = 40;

/** Tag-tag milik kunci `key` di ParentTree, atau null. Kuncinya terurut, jadi dicari separuh demi separuh. */
function tagsOf(parentTree, key) {
  let node = parentTree;
  for (let level = 0; level < 20 && node?.isDictionary(); level++) {
    const nums = node.get('Nums');
    let [low, high] = [0, nums.isArray() ? nums.length >> 1 : 0];
    while (low < high) {
      const middle = (low + high) >> 1;
      const at = nums.get(middle * 2).asNumber();
      if (at === key) return nums.get(middle * 2 + 1);
      if (at < key) low = middle + 1;
      else high = middle;
    }
    const kids = node.get('Kids');
    node = null;
    for (let i = 0; !node && kids.isArray() && i < kids.length; i++) {
      const limits = kids.get(i).get('Limits');
      if (limits.isArray() && limits.get(0).asNumber() <= key && key <= limits.get(1).asNumber()) node = kids.get(i);
    }
  }
  return null;
}

function depthOfTags(tags) {
  const depths = new Map(); // nomor objek → kedalamannya; induk yang sama dipakai banyak tag
  const depthOf = (tag, left) => {
    if (!left) return Infinity;
    if (!tag.isDictionary()) return 0;
    const id = tag.asIndirect();
    if (!id || !depths.has(id)) depths.set(id, 1 + depthOf(tag.get('P'), left - 1));
    return depths.get(id);
  };
  let deepest = 0;
  for (let i = 0; i < tags.length && deepest <= MAX_TAG_DEPTH; i++) deepest = Math.max(deepest, depthOf(tags.get(i), MAX_TAG_DEPTH + 1));
  return deepest;
}

/** Halaman yang isinya terhubung ke pohon tag dokumen, diperiksa dari kamusnya supaya dokumen biasa tidak dibaca dua kali. */
function isTagged(pdfDoc, pageIndex) {
  const parentTree = core.getCatalog(pdfDoc).get('StructTreeRoot', 'ParentTree');
  const key = pdfDoc.findPage(pageIndex).get('StructParents');
  const tags = parentTree.isDictionary() && key.isNumber() ? tagsOf(parentTree, key.asNumber()) : null;
  return Boolean(tags?.isArray()) && depthOfTags(tags) <= MAX_TAG_DEPTH;
}

/** Potongan teks bertag judul: [{ heading: { level, id }, x, y, size, letters }] dengan titik tengahnya dalam 0..1. */
function headingPieces(page) {
  const [x0, y0, x1, y1] = page.getBounds();
  const st = page.toStructuredText('preserve-whitespace,structured');
  let blocks;
  try {
    ({ blocks } = JSON.parse(st.asJSON()));
  } finally {
    st.destroy();
  }
  const pieces = [];
  let count = 0;
  const collect = (list, heading, last) => {
    for (const block of list || []) {
      if (block.type === 'structure') {
        const tag = /^H([1-6])?$/.exec(block.std);
        collect(block.contents, tag ? { level: Number(tag[1] || 1), id: count++ } : heading, tag ? {} : last);
        continue;
      }
      if (!heading) continue;
      for (const { bbox: b, font, text } of block.lines || []) {
        // MuPDF menitipkan isi tanpa tag (kaki halaman) ke tag sebelumnya. Yang hurufnya berbeda atau letaknya jauh bukan bagian judul.
        const near = !last.size || (Math.abs(font.size - last.size) < last.size * 0.15 && Math.max(b.y - last.y1, last.y0 - b.y - b.h) < last.size * 1.5);
        if (!near) continue;
        Object.assign(last, { size: font.size, y0: b.y, y1: b.y + b.h });
        pieces.push({ heading, x: (b.x + b.w / 2 - x0) / (x1 - x0), y: (b.y + b.h / 2 - y0) / (y1 - y0), letters: text.replace(/\s+/g, '').length });
      }
    }
  };
  collect(blocks, null, {});
  return pieces;
}

/**
 * Baris (dari linesOf) yang bertag H1 sampai H6 mendapat `heading: { level, id }`; baris dari judul yang sama ber-id sama.
 * Pembaca layar memakainya untuk melompat antarjudul.
 */
function markHeadings(pdfDoc, pageIndex, lines) {
  if (!lines.length || !isTagged(pdfDoc, pageIndex)) return;
  const page = pdfDoc.loadPage(pageIndex);
  let pieces = [];
  try {
    pieces = headingPieces(page);
  } catch (err) {
    core.reportError('pdf-text-layer, judul bertag', err); // teksnya tetap bisa dibaca, hanya tanpa judul
  } finally {
    core.destroyQuietly(page);
  }
  if (!pieces.length) return;
  for (const line of lines) {
    const x0 = Math.min(...line.words.map((w) => w.x));
    const y0 = Math.min(...line.words.map((w) => w.y));
    const x1 = Math.max(...line.words.map((w) => w.x + w.w));
    const y1 = Math.max(...line.words.map((w) => w.y + w.h));
    // Nomor bab sering bertag sendiri, jadi satu baris bisa terdiri dari beberapa potongan.
    const inside = pieces.filter((p) => p.x >= x0 && p.x <= x1 && p.y >= y0 && p.y <= y1);
    const letters = line.words.reduce((n, w) => n + w.t.length, 0);
    if (inside.length && inside.reduce((n, p) => n + p.letters, 0) >= letters * 0.6) line.heading = inside[0].heading;
  }
}

/** Teks isi sebuah halaman beserta `lines` dari linesOf(). */
function buildTextLayer(page) {
  const layer = readTextLayer(page);
  return { ...layer, lines: linesOf(layer) };
}

const COMB_FIELD = 1 << 24;
function isComb(widget) {
  const flags = widget.getObject().getInheritable('Ff');
  return widget.getFieldType() === 'text' && flags.isNumber() && Boolean(flags.asNumber() & COMB_FIELD);
}

/**
 * Teks yang terlihat di halaman tetapi bukan bagian isinya, jadi tidak ikut di readTextLayer(): isian formulir,
 * kotak teks, dan stempel. Bentuk hasilnya sama.
 */
function readOverlayLayer(mupdf, pdfDoc, pageIndex) {
  const builder = layerBuilder();
  const annots = pdfDoc.findPage(pageIndex).get('Annots');
  const drawn = annots.isArray() && Array.from({ length: annots.length }, (_, i) => annots.get(i).get('Subtype')).some((type) => type.isName() && !['Link', 'Popup'].includes(type.asName()));
  if (!drawn) return builder.done();
  const page = pdfDoc.loadPage(pageIndex);
  const readDrawing = (draw, options) => {
    const list = new mupdf.DisplayList(page.getBounds());
    const device = new mupdf.DisplayListDevice(list);
    try {
      draw(device, mupdf.Matrix.identity);
      device.close();
      builder.read(list, options);
    } finally {
      core.destroyQuietly(device, list);
    }
  };
  try {
    const unsigned = new Set(core.emptySignatures(page));
    const widgets = page.getWidgets().filter((w) => !unsigned.has(w));
    const combs = widgets.filter(isComb);
    readDrawing((device, matrix) => {
      page.runPageAnnots(device, matrix);
      for (const w of widgets) if (!combs.includes(w)) w.run(device, matrix);
    });
    for (const w of combs) readDrawing((device, matrix) => w.run(device, matrix), { joined: true });
    return builder.done();
  } finally {
    core.destroyQuietly(page);
  }
}

/** Kata yang memuat letak `at` di layer.text. */
function wordAt({ words }, at) {
  let low = 0;
  let high = words.length / WORD - 1;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (words[middle * WORD] <= at) low = middle;
    else high = middle - 1;
  }
  return low;
}

/** Kotak-kotak (per baris) yang menutupi karakter [start, end) dari `layer.text`. */
function rectsForRange(layer, start, end) {
  const perLine = new Map();
  for (let i = wordAt(layer, start); i < wordCount(layer) && layer.words[i * WORD] < end; i++) {
    const [at, line, angle, ...box] = layer.words.subarray(i * WORD, (i + 1) * WORD);
    const [x, y, w, h] = box.map((v) => v / 1e5);
    const stop = Math.min(end, wordEnd(layer, i)); // pemisah sesudahnya tidak punya tempat di halaman
    for (let k = Math.max(start, at); k < stop; k++) {
      const f0 = layer.edges[k] / 1000;
      const f1 = layer.edges[k + 1] / 1000;
      let r;
      if (angle === 0) r = [x + w * f0, y, x + w * f1, y + h];
      else if (angle === 90) r = [x, y + h * f0, x + w, y + h * f1];
      else if (Math.abs(angle) === 180) r = [x + w * (1 - f1), y, x + w * (1 - f0), y + h];
      else if (angle === -90) r = [x, y + h * (1 - f1), x + w, y + h * (1 - f0)];
      else r = [x, y, x + w, y + h];
      const all = perLine.get(line);
      if (!all) perLine.set(line, r);
      else {
        all[0] = Math.min(all[0], r[0]);
        all[1] = Math.min(all[1], r[1]);
        all[2] = Math.max(all[2], r[2]);
        all[3] = Math.max(all[3], r[3]);
      }
    }
  }
  return [...perLine.values()].map(([x0, y0, x1, y1]) => ({ xNorm: round(x0), yNorm: round(y0), wNorm: round(x1 - x0), hNorm: round(y1 - y0) }));
}

const stripAccents = (ch) => {
  const base = ch.normalize('NFD').replace(/[̀-ͯ]/g, '');
  return base.length === ch.length ? base : ch;
};

/** Teks tanpa tanda aksen; panjangnya tetap, jadi letak temuan di sini sama dengan letaknya di teks aslinya. */
const foldAccents = (text) => text.replace(/[^\x00-\x7f]/gu, (ch) => stripAccents(ch));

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

/** Lewati temuan kosong. Dari tengah emoji, pola `u` kembali ke depannya dan tidak pernah selesai, jadi emoji dilewati utuh. */
const skipEmptyMatch = (pattern, text) => {
  pattern.lastIndex += text.codePointAt(pattern.lastIndex) > 0xffff ? 2 : 1;
};

/**
 * Cari di sebuah teks. `context` = jumlah huruf di kiri dan kanan temuan; `plain` = hasil foldAccents() bila sudah ada.
 * @returns [{ start, end, before, text, after }]
 */
function findText(text, pattern, { ignoreAccents = true, plain = null, limit = Infinity, context = 40, accept = null } = {}) {
  const source = ignoreAccents ? plain ?? foldAccents(text) : text;
  const clean = (s) => s.replace(/\s+/g, ' ');
  const out = [];
  pattern.lastIndex = 0;
  let m;
  while (out.length < limit && (m = pattern.exec(source)) !== null) {
    if (m[0].length === 0) {
      skipEmptyMatch(pattern, source);
      continue;
    }
    const start = m.index;
    const end = start + m[0].length;
    if (accept && !accept(start, end)) continue;
    out.push({ start, end, before: clean(text.slice(Math.max(0, start - context), start)), text: clean(text.slice(start, end)), after: clean(text.slice(end, end + context)) });
  }
  return out;
}

/** Cari di teks sebuah halaman. Temuan yang isinya hanya jarak antarkata tidak dihitung, karena tidak ada yang bisa disorot. */
const findOnPage = (text, pattern, options) => findText(text, pattern, { ...options, accept: (start, end) => /[^ \n]/.test(text.slice(start, end)) });

module.exports = { readTextLayer, readOverlayLayer, linesOf, markHeadings, buildTextLayer, rectsForRange, buildSearchPattern, foldAccents, skipEmptyMatch, findText, findOnPage, stripAccents };
