// Pembaca teks yang cepat dibandingkan dengan cara lamanya, yang mengambil huruf satu per satu lewat walk() milik mupdf. Kata,
// letak huruf, temuan, nomor temuan, dan sorotannya harus sama persis, juga setelah halamannya diputar, dipindah, atau dihapus.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pdf-teks-test-'));
process.env.PDFPRO_RECOVERY_DIR = path.join(tmp, 'pemulihan');
const core = require('../src/main/pdf-core');
const { buildTextLayer, readTextLayer, readOverlayLayer, linesOf, buildSearchPattern, findOnPage, stripAccents } = require('../src/main/pdf-text-layer');
const { createPageText, reverseArrangement } = require('../src/main/page-text');
const session = require('../src/main/pdf-session-engine');
const { searchFiles } = require('../src/main/pdf-search-engine');
const { fillAndCreateFormFields } = require('../src/main/pdf-forms-engine');

// ---------------------------------------------------------------------------
// Cara lama, disalin apa adanya
// ---------------------------------------------------------------------------
const round = (v) => Math.round(v * 1e5) / 1e5;
function oldLines(source, { joined = false } = {}) {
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
  st.walk({
    beginLine(_bbox, _wmode, dir) {
      if (joined && line) return;
      line = { a: Math.round((Math.atan2(dir[1], dir[0]) * 180) / Math.PI), dir, words: [] };
    },
    onChar(c, _origin, _font, size, q) {
      if (!line) return;
      if (/\s/.test(c) || c === '\u200b' || c === '\ufeff') {
        closeWord();
        return;
      }
      const along = (x, y) => x * line.dir[0] + y * line.dir[1];
      const from = Math.min(along(q[0], q[1]), along(q[2], q[3]));
      const to = Math.max(along(q[0], q[1]), along(q[2], q[3]));
      const x0 = Math.min(q[0], q[2], q[4], q[6]);
      const y0 = Math.min(q[1], q[3], q[5], q[7]);
      const x1 = Math.max(q[0], q[2], q[4], q[6]);
      const y1 = Math.max(q[1], q[3], q[5], q[7]);
      if (word && !joined && Math.abs(from - word.end) > size * 0.6) closeWord();
      if (!word) word = { chars: [], edges: [from], start: from, end: to, x0, y0, x1, y1, size };
      else if (joined) word.edges[word.edges.length - 1] = (word.end + from) / 2;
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
  st.destroy();
  return lines;
}

function oldLayerOf(lines) {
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
  return { lines, text: text.join(''), map };
}

function oldOverlay(mupdf, pdfDoc, pageIndex) {
  const annots = pdfDoc.findPage(pageIndex).get('Annots');
  const drawn = annots.isArray() && Array.from({ length: annots.length }, (_, i) => annots.get(i).get('Subtype')).some((type) => type.isName() && !['Link', 'Popup'].includes(type.asName()));
  if (!drawn) return oldLayerOf([]);
  const isComb = (widget) => {
    const flags = widget.getObject().getInheritable('Ff');
    return widget.getFieldType() === 'text' && flags.isNumber() && Boolean(flags.asNumber() & (1 << 24));
  };
  const page = pdfDoc.loadPage(pageIndex);
  const drawing = (draw, options) => {
    const list = new mupdf.DisplayList(page.getBounds());
    const device = new mupdf.DisplayListDevice(list);
    draw(device, mupdf.Matrix.identity);
    device.close();
    const lines = oldLines(list, options);
    core.destroyQuietly(device, list);
    return lines;
  };
  const unsigned = new Set(core.emptySignatures(page));
  const widgets = page.getWidgets().filter((w) => !unsigned.has(w));
  const combs = widgets.filter(isComb);
  const layer = oldLayerOf([
    ...drawing((device, matrix) => {
      page.runPageAnnots(device, matrix);
      for (const w of widgets) if (!combs.includes(w)) w.run(device, matrix);
    }),
    ...combs.flatMap((w) => drawing((device, matrix) => w.run(device, matrix), { joined: true })),
  ]);
  page.destroy();
  return layer;
}

function oldRects(layer, start, end) {
  const perLine = new Map();
  for (let i = start; i < end; i++) {
    const [li, wi, ci] = layer.map.slice(i * 3, i * 3 + 3);
    const line = layer.lines[li];
    const w = line.words[wi];
    if (ci >= w.t.length) continue;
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

function oldSearchLayer(layer, pattern, ignoreAccents) {
  const { text } = layer;
  const hay = ignoreAccents ? [...text].map(stripAccents).join('') : text;
  const source = hay.length === text.length ? hay : text;
  const clean = (s) => s.replace(/\s+/g, ' ');
  const out = [];
  pattern.lastIndex = 0;
  let m;
  while ((m = pattern.exec(source)) !== null) {
    if (m[0].length === 0) {
      pattern.lastIndex++;
      continue;
    }
    const start = m.index;
    const end = start + m[0].length;
    const rects = oldRects(layer, start, end);
    if (rects.length) out.push({ rects, before: clean(text.slice(Math.max(0, start - 40), start)), text: clean(text.slice(start, end)), after: clean(text.slice(end, end + 40)) });
  }
  return out;
}

const oldPages = (mupdf, doc) =>
  Array.from({ length: doc.countPages() }, (_, i) => {
    const page = doc.loadPage(i);
    const content = oldLayerOf(oldLines(page));
    page.destroy();
    return [content, oldOverlay(mupdf, doc, i)];
  });
const oldSearch = (pages, query, { caseSensitive = false, wholeWord = false, regex = false, ignoreAccents = true } = {}) => {
  const pattern = buildSearchPattern(ignoreAccents && !regex ? [...query].map(stripAccents).join('') : query, { caseSensitive, wholeWord, regex });
  return pages.flatMap((layers, pageIndex) => layers.flatMap((layer) => oldSearchLayer(layer, pattern, ignoreAccents).map((m) => ({ pageIndex, ...m }))));
};

// ---------------------------------------------------------------------------
// Dokumen uji
// ---------------------------------------------------------------------------
/** Pemetaan huruf di file ke teks: satu kode bisa berarti beberapa huruf (ligatur), huruf Ibrani, atau huruf di luar 16 bit. */
const UNICODE = { A: '0066 0069', B: '0066 0066 006C', C: 'D835 DC00', D: 'D83D DE00', E: '00E9', F: '0065 0301', G: '200B', H: '00A0', I: '00AD', a: '05D0', b: '05D1', c: '05D2', d: '0627', e: '0628', f: '0644', g: '0301' };
const toUnicode = () =>
  ['/CIDInit /ProcSet findresource begin 12 dict begin begincmap /CMapName /Uji def /CMapType 2 def 1 begincodespacerange <00> <FF> endcodespacerange', `${Object.keys(UNICODE).length} beginbfchar`]
    .concat(Object.entries(UNICODE).map(([ch, hex]) => `<${ch.charCodeAt(0).toString(16)}> <${hex.replaceAll(' ', '')}>`), ['endbfchar endcmap end end'])
    .join('\n');

const at = (text, x, y, size = 12) => `BT /F1 ${size} Tf ${x} ${y} Td (${text}) Tj ET\n`;
const turned = (text, x, y, degrees, size = 12, font = 'F1') => {
  const [c, s] = [Math.cos((degrees * Math.PI) / 180), Math.sin((degrees * Math.PI) / 180)].map((v) => v.toFixed(5));
  return `BT /${font} ${size} Tf ${c} ${s} ${-s} ${c} ${x} ${y} Tm (${text}) Tj ET\n`;
};
const paragraph = (lines, x, y, size = 11) => lines.map((text, i) => at(text, x, y - i * (size + 4), size)).join('');

const PAGES = {
  biasa: { content: paragraph(['Surat kontrak nomor 045/SPK/2026 untuk Andr\\351 dan ZO\\313.', 'KONTRAK baru: kontrak-kontrak lama, sub_kontrak, dan kontrakan.'], 60, 760) },
  terpenggal: { content: paragraph(['Para pihak menyetujui per-', 'janjian ini tanpa syarat, dan kon-', 'trak berlaku sejak ditanda-', 'tangani oleh kedua', 'belah pihak.'], 60, 760) },
  kolom: { content: paragraph(['Kolom kiri memuat', 'perjanjian pertama', 'dan kontrak satu.'], 50, 760) + paragraph(['Kolom tengah memuat', 'perjanjian kedua', 'dan kontrak dua.'], 230, 760) + paragraph(['Kolom kanan memuat', 'perjanjian ketiga', 'dan kontrak tiga.'], 410, 760) },
  diputar90: { rotate: 90, content: paragraph(['Halaman yang diputar memuat kontrak.', 'Baris keduanya juga.'], 60, 700) },
  diputar180: { rotate: 180, content: paragraph(['Halaman terbalik memuat kontrak.', 'Baris keduanya juga.'], 60, 700) },
  diputar270: { rotate: 270, box: [20, 30, 500, 760], content: paragraph(['Halaman miring memuat kontrak.', 'Baris keduanya juga.'], 60, 700) },
  tulisanMiring: { content: turned('kontrak tegak ke atas', 100, 300, 90) + turned('kontrak ke bawah', 200, 700, -90) + turned('kontrak terbalik', 400, 500, 180) + turned('kontrak miring sedikit', 250, 300, 37) + turned('kontrak rapat', 300, 200, 12, 9) },
  ligatur: { content: 'BT /F2 14 Tf 60 700 Td (A B xAx keteranganB kontrak E F CD kontrakCD) Tj ET\n' },
  jarak: { content: 'BT /F2 14 Tf 60 700 Td (kontrakGbaru konHtrak konItrak g konIgtrak) Tj ET\nBT /F1 12 Tf 60 650 Td [(kon) -200 (trak) -900 (jauh) 300 (rapat) 700 (tumpuk)] TJ ET\nBT /F1 12 Tf 8 Tc 60 600 Td (kontrak renggang) Tj ET\nBT /F1 12 Tf 60 550 Td (dua   spasi    dan\\011tab) Tj ET\n' },
  kananKeKiri: { content: 'BT /F2 16 Tf 60 700 Td (abc cba kontrak abc) Tj ET\nBT /F2 16 Tf 60 660 Td (def fed) Tj ET\nBT /F2 16 Tf 60 620 Td (abc 123 kontrak) Tj ET\n' },
  luarHalaman: { box: [50, 50, 400, 500], content: at('kontrak di tepi yang terpotong batas halaman', 350, 480) + at('kontrak di luar', -900, 3000) + at('kecil sekali kontrak', 60, 100, 0.4) + at('BESAR', 60, 200, 160) },
  gambar: { content: '0.8 g 0 0 595 842 re f' },
  kosong: { content: '' },
};
const names = Object.keys(PAGES);

const QUERIES = [
  ['kontrak'], ['KONTRAK'], ['perjanjian'], ['ditandatangani'], ['kontrak satu'], ['kedua belah'], ['andre'], ['Andr\xe9'], ['zoe'], ['fi'], ['affl'], ['ffl'], ['e\u0301'], ['\xe9'], ['kon'], ['.'], ['045/SPK/2026'], ['sub_kontrak'],
  ['\u05d0'], ['\u05d0\u05d1\u05d2'], ['\u0627'], ['\ud835\udc00'], ['\ud83d\ude00'], ['a'], ['dua spasi'], ['3273012345'], ['zulkarnain'], ['persetujuan direksi'],
  ['kontrak|perjanjian', { regex: true }], ['\\s+', { regex: true }], ['\\d+', { regex: true }], ['^\\S+', { regex: true }], ['n\\s+k', { regex: true }], ['.{50}', { regex: true }], ['[^a]\\n[^a]', { regex: true }], ['\\p{Lu}+', { regex: true }], ['.', { regex: true }],
];
const FLAGS = [false, true].flatMap((caseSensitive) => [false, true].flatMap((wholeWord) => [false, true].map((ignoreAccents) => ({ caseSensitive, wholeWord, ignoreAccents }))));

(async () => {
  const mupdf = await core.getMuPDF();
  let passed = 0;
  let total = 0;
  async function test(name, fn) {
    total++;
    try {
      await fn();
      passed++;
      console.log(`  [PASS] ${name}`);
    } catch (err) {
      console.error(`  [FAIL] ${name}`);
      console.error(err);
      process.exitCode = 1;
    }
  }
  const ok = (res) => {
    assert.equal(res.ok, true, res.error);
    return res;
  };
  const p = (name) => path.join(tmp, name);

  function makePdf(name, pages) {
    const doc = new mupdf.PDFDocument();
    const plain = doc.addSimpleFont(new mupdf.Font('Helvetica'), 'Latin');
    const mapped = doc.addObject({});
    for (const [key, value] of [['Type', 'Font'], ['Subtype', 'Type1'], ['BaseFont', 'Helvetica'], ['Encoding', 'WinAnsiEncoding']]) mapped.put(key, doc.newName(value));
    mapped.put('ToUnicode', doc.addStream(toUnicode(), {}));
    const resources = doc.addObject({ Font: { F1: plain, F2: mapped } });
    for (const { box = [0, 0, 595, 842], rotate = 0, content } of pages) doc.insertPage(-1, doc.addPage(box, rotate, resources, content));
    fs.writeFileSync(p(name), Buffer.from(doc.saveToBuffer('compress').asUint8Array()));
    doc.destroy();
    return p(name);
  }

  /** Dokumen dengan semua jenis halaman, ditambah halaman berisi formulir, komentar, kotak teks, dan stempel. */
  async function makeBook(name) {
    const spot = (pageIndex, yNorm, xNorm = 0.1) => ({ pageIndex, xNorm, yNorm, wNorm: 0.5, hNorm: 0.04 });
    const plain = makePdf(`polos-${name}`, [...Object.values(PAGES), { content: at('Formulir pemohon', 60, 780) }, { rotate: 90, content: at('Formulir miring', 60, 780) }]);
    const file = p(name);
    const [form, tilted] = [names.length, names.length + 1];
    const fields = [form, tilted].flatMap((page, k) => [
      { kind: 'text', name: `nama${k}`, value: 'Zulkarnain Hakim', ...spot(page, 0.3) },
      { kind: 'comb', name: `nik${k}`, maxLength: 16, value: '3273012345678901', ...spot(page, 0.4) },
      { kind: 'dropdown', name: `kota${k}`, options: ['Medan', 'Kontrak'], value: 'Kontrak', ...spot(page, 0.5) },
    ]);
    ok(await fillAndCreateFormFields({ filePath: plain, outputPath: file, newFields: fields }));
    const { sessionId } = ok(await session.sessionOpen({ filePath: file }));
    const create = (spec) => ({ action: 'create', spec });
    ok(
      await session.sessionAnnotate({
        sessionId,
        actions: [form, tilted, 0].flatMap((page) => [
          create({ type: 'freetext', contents: 'Persetujuan direksi untuk kontrak Zulkarnain', ...spot(page, 0.6) }),
          create({ type: 'note', contents: 'Catatan kontrak yang tidak tergambar', ...spot(page, 0.7) }),
          create({ type: 'highlight', contents: 'kontrak', quads: [[0.1, 0.1, 0.3, 0.1, 0.1, 0.12, 0.3, 0.12]], pageIndex: page }),
        ]),
      })
    );
    ok(await session.sessionSave({ sessionId }));
    await session.sessionClose({ sessionId });
    return file;
  }

  console.log('\nMembandingkan pembaca teks yang cepat dengan cara lamanya...\n');
  const book = await makeBook('semua.pdf');
  const labels = [...names, 'formulir', 'formulirMiring'];
  const reference = core.openAuthenticatedPdf(mupdf, book, '');
  const pages = oldPages(mupdf, reference);

  await test('Isi dokumen uji benar-benar memuat jenis halaman yang dimaksud', () => {
    const textOf = (name) => pages[labels.indexOf(name)].map((layer) => layer.text).join('|');
    assert.match(textOf('ligatur'), /fi ffl xfix/);
    assert.match(textOf('ligatur'), /\ud400/, 'huruf di luar 16 bit terpotong menjadi huruf lain, seperti yang selalu terjadi di walk()');
    assert.match(textOf('kananKeKiri'), /[\u05d0-\u05d2]/);
    assert.match(textOf('terpenggal'), /per-\njanjian/);
    assert.match(textOf('formulir'), /\|.*Zulkarnain Hakim/s);
    assert.match(textOf('formulirMiring'), /3273012345678901/);
    assert.deepEqual([textOf('gambar'), textOf('kosong')], ['|', '|']);
    const angles = new Set(pages.flatMap(([content]) => content.lines.map((l) => l.a)));
    for (const a of [0, 90, -90, 180, -37]) assert.ok([...angles].some((x) => Math.abs(x) === Math.abs(a) && (a !== 90 || x === 90)), `sudut ${a}: ${[...angles]}`);
  });

  await test('Kata, letak huruf, dan ukuran font sama persis, lewat memori MuPDF maupun lewat walk()', () => {
    const { rawMuPDF } = core;
    assert.ok(rawMuPDF(), 'memori MuPDF terjangkau');
    for (const way of [rawMuPDF, () => null]) {
      core.rawMuPDF = way;
      try {
        pages.forEach(([content, overlay], i) => {
          const page = reference.loadPage(i);
          const layer = buildTextLayer(page);
          page.destroy();
          assert.equal(layer.text, content.text, labels[i]);
          assert.deepEqual(layer.lines, content.lines, labels[i]);
          const above = readOverlayLayer(mupdf, reference, i);
          assert.equal(above.text, overlay.text, `${labels[i]}, isian`);
          assert.deepEqual(linesOf(above), overlay.lines, `${labels[i]}, isian`);
        });
      } finally {
        core.rawMuPDF = rawMuPDF;
      }
    }
  });

  await test('Temuan, nomor, kalimat, dan sorotannya sama untuk semua kata, pilihan, dan jenis halaman', async () => {
    const { sessionId } = ok(await session.sessionOpen({ filePath: book }));
    let compared = 0;
    for (const [query, options] of QUERIES) {
      for (const flags of FLAGS) {
        const all = { ...flags, ...options };
        const expected = oldSearch(pages, query, all);
        const { matches } = ok(await session.sessionSearch({ sessionId, query, ...all }));
        assert.deepEqual(matches, expected, `${query} ${JSON.stringify(all)}`);
        compared += expected.length;
      }
    }
    await session.sessionClose({ sessionId });
    assert.ok(compared > 5000, `hanya ${compared} temuan dibandingkan`);
  });

  await test('Cari di Banyak File menomori temuannya sama seperti pembaca', async () => {
    for (const [query, options] of QUERIES) {
      const { files } = ok(await searchFiles({ places: [book], query, everywhere: false, ...options }));
      const expected = new Map();
      for (const m of oldSearch(pages, query, options)) expected.set(m.pageIndex, [...(expected.get(m.pageIndex) || []), m.text]);
      const wanted = [...expected].flatMap(([pageIndex, texts]) => texts.map((text, nth) => ({ pageIndex, nth, text })));
      assert.deepEqual((files[0]?.matches || []).map(({ pageIndex, nth, text }) => ({ pageIndex, nth, text })), wanted.slice(0, 200), query);
      assert.equal(files[0]?.total || 0, wanted.length, query);
    }
  });

  await test('Sesudah diputar, dihapus, dipindah, disisipi, diurungkan, dan disimpan, hasilnya sama dengan membaca ulang dokumennya', async () => {
    const file = await makeBook('disunting.pdf');
    const extra = makePdf('sisipan.pdf', [{ content: at('Halaman sisipan memuat kontrak tambahan', 60, 700) }, { rotate: 90, content: at('Sisipan kedua, juga kontrak', 60, 700) }]);
    const { sessionId } = ok(await session.sessionOpen({ filePath: file }));
    const live = session.getSessionDocument(sessionId);
    const call = async (fn, payload = {}) => ok(await session[fn]({ sessionId, ...payload }));
    const pagesOp = (payload) => call('sessionPages', payload);
    const known = () => live.text.usage().texts.content;
    const check = async (step) => {
      const now = oldPages(live.mupdf, live.doc);
      for (const query of ['kontrak', 'zulkarnain', 'halaman']) assert.deepEqual((await call('sessionSearch', { query })).matches, oldSearch(now, query), `${step}: ${query}`);
      for (const i of [0, 3, now.length - 1]) assert.deepEqual((await call('sessionTextLayer', { pageIndex: i })).lines, now[i][0].lines, `${step}: teks halaman ${i + 1}`);
      assert.equal(known().length, live.pages.length, step);
    };
    await check('dibuka');
    const count = live.pages.length;
    const except = (...gone) => Array.from({ length: live.pages.length }, (_, i) => i).filter((i) => !gone.includes(i));

    await pagesOp({ op: 'rotate', pages: [0, 4], delta: 90 });
    assert.deepEqual(known(), except(0, 4), 'hanya halaman yang diputar yang dibaca lagi');
    await check('diputar');
    await call('sessionUndo');
    assert.deepEqual(known(), except(0, 4));
    await check('putaran diurungkan');
    await call('sessionRedo');
    await check('putaran diulangi');

    await pagesOp({ op: 'delete', pages: [1, 5] });
    assert.deepEqual(known(), except());
    await check('dihapus');
    await call('sessionUndo');
    assert.deepEqual(known(), except(1, 5));
    await check('penghapusan diurungkan');

    await pagesOp({ op: 'reorder', order: [...Array(count).keys()].reverse() });
    assert.deepEqual(known(), except());
    await check('dibalik urutannya');
    await call('sessionUndo');
    assert.deepEqual(known(), except());
    await check('urutan dikembalikan');
    await call('sessionRedo');
    await check('urutan dibalik lagi');

    await pagesOp({ op: 'arrange', sequence: [2, 0, 1, 2, 3, 0, ...Array.from({ length: count - 5 }, (_, i) => i + 5)] });
    assert.deepEqual(known(), except(3, 5), 'salinan halaman dibaca sendiri');
    await check('digandakan');
    await call('sessionUndo');
    assert.deepEqual(known(), except(4));
    await check('penggandaan diurungkan');

    await pagesOp({ op: 'insertBlank', at: 2, count: 3 });
    assert.deepEqual(known(), except(2, 3, 4));
    await check('disisipi halaman kosong');
    await pagesOp({ op: 'insertFile', at: 1, filePath: extra });
    assert.deepEqual(known(), except(1, 2));
    await check('disisipi file');
    await pagesOp({ op: 'replaceFile', pages: [0, 6], filePath: extra });
    assert.deepEqual(known(), except(0, 6));
    await check('diganti isinya');
    await pagesOp({ op: 'labels', from: 0, to: 3, style: 'r' });
    assert.deepEqual(known(), except());
    await check('dinomori ulang');
    await call('sessionAnnotate', { actions: [{ action: 'create', spec: { type: 'freetext', contents: 'kontrak susulan Zulkarnain', pageIndex: 3, xNorm: 0.1, yNorm: 0.2, wNorm: 0.5, hNorm: 0.05 } }] });
    assert.deepEqual(known(), except());
    await check('diberi kotak teks');
    for (let i = 0; i < 5; i++) {
      await call('sessionUndo');
      await check(`urungkan ke-${i + 1}`);
    }
    for (let i = 0; i < 5; i++) {
      await call('sessionRedo');
      await check(`ulangi ke-${i + 1}`);
    }

    // Sesudah diserialkan, urungkan memutar ulang semua langkah di dokumen yang baru dibuka.
    await call('sessionExtract', { pages: [0], outputPath: p('potongan.pdf') });
    await check('diekstrak');
    await call('sessionUndo');
    assert.deepEqual(known(), except());
    await check('diurungkan lewat pemutaran ulang');
    for (let i = 0; i < 3; i++) await call('sessionUndo');
    await check('diurungkan tiga kali');
    for (let i = 0; i < 4; i++) await call('sessionRedo');
    await check('diulangi empat kali');

    await call('sessionSave');
    assert.deepEqual(known(), except(), 'menyimpan tidak mengubah isi halaman');
    await check('disimpan');
    await pagesOp({ op: 'delete', pages: [0] });
    await check('dihapus sesudah disimpan');
    const failed = await session.sessionPages({ sessionId, op: 'delete', pages: except() });
    assert.equal(failed.ok, false);
    await check('perubahan yang gagal');
    await session.sessionClose({ sessionId });
  });

  /** Dokumen dari `source` yang susunannya diubah langsung oleh `edit(doc, root)`. */
  function reshape(name, source, edit) {
    const doc = core.openAuthenticatedPdf(mupdf, source, '');
    edit(doc, core.getCatalog(doc));
    fs.writeFileSync(p(name), Buffer.from(doc.saveToBuffer('compress').asUint8Array()));
    doc.destroy();
    return p(name);
  }
  /** Membuka `file`, lalu run() mendapat pemanggil sesi dan pemeriksa: temuan dan teksnya harus sama dengan membaca ulang dokumennya. */
  async function withDocument(file, run) {
    const { sessionId } = ok(await session.sessionOpen({ filePath: file }));
    const live = session.getSessionDocument(sessionId);
    const call = async (fn, payload = {}) => ok(await session[fn]({ sessionId, ...payload }));
    const check = async (step, queries) => {
      const now = oldPages(live.mupdf, live.doc);
      for (const query of queries) assert.deepEqual((await call('sessionSearch', { query })).matches, oldSearch(now, query), `${step}: ${query}`);
      for (const [i, [content]] of now.entries()) assert.deepEqual((await call('sessionTextLayer', { pageIndex: i })).lines, content.lines, `${step}: teks halaman ${i + 1}`);
      return now.map(([content]) => content.text.trim());
    };
    try {
      await run(call, check, live);
    } finally {
      await session.sessionClose({ sessionId });
    }
  }

  await test('Halaman yang objeknya dipakai di dua tempat ikut dibaca lagi di keduanya saat diputar', async () => {
    const twice = reshape('kembar.pdf', makePdf('tunggal.pdf', [{ content: at('kontrak pertama', 60, 700) }, { content: at('kontrak kedua', 60, 700) }]), (_doc, root) => {
      root.get('Pages', 'Kids').push(root.get('Pages', 'Kids').get(0));
      root.get('Pages').put('Count', 3);
    });
    await withDocument(twice, async (call, check) => {
      await check('dibuka', ['kontrak']);
      await call('sessionPages', { op: 'rotate', pages: [0], delta: 90 });
      await check('diputar', ['kontrak']);
      await call('sessionUndo');
      await check('diurungkan', ['kontrak']);
    });
  });

  await test('Layer tersembunyi di halaman sisipan: yang ditemukan tetap sama dengan yang tergambar sesudah diekstrak dan disimpan', async () => {
    const layered = (name, words) =>
      reshape(name, makePdf(`polos-${name}`, words.map((word) => ({ content: `${at(`kontrak ${word}`, 60, 700)}/OC /L BDC ${at(`rahasia ${word}`, 60, 600)}EMC\n` }))), (doc, root) => {
        const layer = doc.addObject({ Type: doc.newName('OCG'), Name: doc.newString('Tersembunyi') });
        for (let i = 0; i < doc.countPages(); i++) doc.findPage(i).get('Resources').put('Properties', doc.addObject({ L: layer }));
        root.put('OCProperties', { OCGs: [layer], D: { Order: [layer], OFF: [layer] } });
      });
    const queries = ['kontrak', 'rahasia'];
    const extra = layered('layer-sisipan.pdf', ['tiga', 'empat']);
    for (const file of [layered('layer-utama.pdf', ['satu', 'dua']), makePdf('tanpa-layer.pdf', [{ content: at('kontrak satu', 60, 700) }, { content: at('kontrak dua', 60, 700) }])]) {
      await withDocument(file, async (call, check) => {
        await check('dibuka', queries);
        await call('sessionPages', { op: 'insertFile', at: 1, filePath: extra });
        await check('disisipi', queries);
        await call('sessionExtract', { pages: [0], outputPath: p('potongan-layer.pdf') });
        await call('sessionPages', { op: 'rotate', pages: [0], delta: 90 });
        await check('diputar sesudah diekstrak', queries);
        await call('sessionPages', { op: 'insertFile', at: 1, filePath: extra });
        await check('disisipi lagi', queries);
        await call('sessionSave');
        assert.ok((await check('disimpan', queries)).every((text) => !text.includes('rahasia')), 'layernya tersembunyi di file yang tersimpan');
      });
    }
  });

  await test('Pencarian yang masih berjalan selesai dengan benar walau dokumennya disimpan atau diputar ulang', async () => {
    const long = makePdf('panjang.pdf', Array.from({ length: 40 }, (_, i) => ({ content: at(`kontrak nomor ${i + 1}`, 60, 700) })));
    await withDocument(long, async (call, _check, live) => {
      const note = { actions: [{ action: 'create', spec: { type: 'note', contents: 'uji', pageIndex: 0, xNorm: 0.1, yNorm: 0.1, wNorm: 0.03, hNorm: 0.02 } }] };
      for (const act of [() => call('sessionSave'), async () => { await call('sessionExtract', { pages: [0], outputPath: p('potongan-panjang.pdf') }); await call('sessionUndo'); }]) {
        await call('sessionAnnotate', note);
        live.text.arrange([]); // semua teksnya dibaca lagi
        const searching = call('sessionSearch', { query: 'kontrak' });
        await act();
        assert.equal((await searching).totalMatches, 40);
      }
    });
  });

  await test('Pola yang bisa cocok dengan kekosongan selesai juga di teks beremoji', async () => {
    const file = makePdf('emoji.pdf', [{ content: '' }]);
    await withDocument(file, async (call) => {
      await call('sessionAnnotate', { actions: [{ action: 'create', spec: { type: 'freetext', contents: 'setuju \ud83d\ude00 ya', pageIndex: 0, xNorm: 0.1, yNorm: 0.2, wNorm: 0.5, hNorm: 0.05 } }] });
      const pattern = buildSearchPattern('\\w*', { regex: true });
      const found = [...'setuju \ud83d\ude00 ya'.matchAll(pattern)].map(([word]) => word).filter(Boolean);
      assert.deepEqual(findOnPage('setuju \ud83d\ude00 ya', pattern).map((m) => m.text), found);
      assert.deepEqual((await call('sessionSearch', { query: '\\w*', regex: true })).matches.map((m) => m.text), found);
    });
  });

  await test('Letak huruf yang disimpan dibatasi tanpa mengubah hasil, dan pencarian berulang tidak saling mengusir', () => {
    const letters = 100;
    const reads = [];
    const read = (kind, i) => {
      reads.push(i);
      return { text: `${kind} ${i} \xe9`, edges: new Float32Array(letters), words: new Float32Array(0) };
    };
    const store = createPageText({ maxPositionBytes: 10 * letters * 4 });
    const search = (run) => {
      reads.length = 0;
      for (let i = 0; i < 30; i++) {
        assert.deepEqual(store.textOf('content', i, read), { text: `content ${i} \xe9`, plain: `content ${i} e` });
        assert.equal(store.layerOf('content', i, read, run).text, `content ${i} \xe9`);
      }
      assert.ok(store.usage().bytes <= 10 * letters * 4);
      return reads.length;
    };
    assert.equal(search(1), 30, 'setiap halaman dibaca sekali walau tempatnya tidak cukup');
    assert.ok(search(2) <= 20, 'yang tersimpan tetap terpakai');
    assert.ok(search(3) <= 20);
    for (let i = 20; i < 30; i++) store.layerOf('content', i, read); // halaman yang tampil selalu mendapat tempat
    reads.length = 0;
    for (let i = 20; i < 30; i++) store.layerOf('content', i, read);
    assert.equal(reads.length, 0);
    store.arrange([29, 28, -1, 3]);
    assert.equal(store.usage().positions, 2);
    assert.equal(store.layerOf('content', 0, read).text, 'content 29 \xe9');
    assert.deepEqual(reverseArrangement([2, -1, 0], 4), [2, -1, 0, -1]);
    store.arrange([]);
    assert.deepEqual([store.usage().bytes, store.usage().positions], [0, 0]);
  });

  await test('Huruf dibaca langsung dari memori MuPDF, tanpa walk() yang membuat objek fon untuk setiap huruf', () => {
    const { walk } = mupdf.StructuredText.prototype;
    mupdf.StructuredText.prototype.walk = () => assert.fail('walk() terpakai');
    const page = reference.loadPage(0);
    try {
      assert.equal(readTextLayer(page).text, pages[0][0].text);
    } finally {
      mupdf.StructuredText.prototype.walk = walk;
      page.destroy();
    }
  });
  reference.destroy();

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`\n${passed}/${total} pengujian teks halaman lolos.`);
})();
