const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const core = require('../src/main/pdf-core');
const model = require('../src/main/pdf-annot-model');
const review = require('../src/main/pdf-review-engine');
const digisign = require('../src/main/pdf-digital-sign-engine');

async function runTests() {
  const mupdf = await core.getMuPDF();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pdf-review-test-'));
  const p = (name) => path.join(tmp, name);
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

  // ---- alat bantu ----
  function obj(doc, v) {
    if (v instanceof mupdf.PDFObject) return v;
    if (typeof v === 'string') return v.startsWith('/') ? doc.newName(v.slice(1)) : doc.newString(v);
    if (typeof v === 'boolean') return doc.newBoolean(v);
    if (Array.isArray(v)) {
      const a = doc.newArray();
      v.forEach((x) => a.push(obj(doc, x)));
      return a;
    }
    if (v && typeof v === 'object') {
      const d = doc.newDictionary();
      for (const [k, x] of Object.entries(v)) d.put(k, obj(doc, x));
      return d;
    }
    return Number.isInteger(v) ? doc.newInteger(v) : doc.newReal(v);
  }
  /** pages: [{ lines:[[teks, x, y, ukuran, tebal?]], rotate, crop, unit, box }] dengan y dari bawah. */
  function makePdf(name, pages = [{}], after = null, options = 'compress') {
    const doc = new mupdf.PDFDocument();
    const fonts = obj(doc, { Font: { F1: doc.addSimpleFont(new mupdf.Font('Helvetica')), F2: doc.addSimpleFont(new mupdf.Font('Helvetica-Bold')) } });
    for (const pg of pages) {
      const ops = (pg.lines || []).map(([t, x, y, s = 11, bold = false]) => `BT /${bold ? 'F2' : 'F1'} ${s} Tf ${x} ${y} Td (${t.replace(/[\\()]/g, '\\$&')}) Tj ET`);
      const page = doc.addPage(pg.box || [0, 0, 595, 842], pg.rotate || 0, fonts, pg.ops || ops.join('\n'));
      if (pg.crop) page.put('CropBox', pg.crop);
      if (pg.unit) page.put('UserUnit', pg.unit);
      doc.insertPage(-1, page);
    }
    after?.(doc);
    fs.writeFileSync(p(name), Buffer.from(doc.saveToBuffer(options).asUint8Array()));
    doc.destroy();
    return p(name);
  }
  const annots = (doc, list, page = 0) => {
    const refs = list.map((a) => doc.addObject(obj(doc, { Type: '/Annot', F: 4, ...a })));
    doc.findPage(page).put('Annots', obj(doc, refs));
    return refs;
  };
  const ok = (res) => {
    assert.equal(res.ok, true, res.error);
    return res;
  };
  const fails = (res, pattern) => {
    assert.equal(res.ok, false, 'seharusnya gagal');
    assert.match(res.error, pattern);
    return res;
  };
  const openPdf = (file, password = '') => core.openAuthenticatedPdf(mupdf, file, password);
  const withDoc = (file, fn, password = '') => {
    const doc = openPdf(file, password);
    try {
      return fn(doc);
    } finally {
      doc.destroy();
    }
  };
  const list = async (file, password = '') => ok(await review.listComments({ filePath: file, password })).comments;
  const near = (a, b, tol = 0.002, what = '') => assert.ok(Math.abs(a - b) <= tol, `${what}: ${a} seharusnya ${b}`);
  const render = (file, pageIndex = 0, scale = 1) =>
    withDoc(file, (doc) => {
      const px = core.pagePixmap(mupdf, doc.loadPage(pageIndex), mupdf.Matrix.scale(scale, scale), mupdf.ColorSpace.DeviceRGB);
      return { width: px.getWidth(), height: px.getHeight(), data: Buffer.from(px.getPixels()) };
    });
  /** Kotak 0..1 semua piksel yang cocok. */
  function inkBox(img, match) {
    let [x0, y0, x1, y1] = [1e9, 1e9, -1, -1];
    for (let y = 0; y < img.height; y++) {
      for (let x = 0; x < img.width; x++) {
        const k = (y * img.width + x) * 3;
        if (match(img.data[k], img.data[k + 1], img.data[k + 2])) [x0, y0, x1, y1] = [Math.min(x0, x), Math.min(y0, y), Math.max(x1, x), Math.max(y1, y)];
      }
    }
    return { x0: x0 / img.width, y0: y0 / img.height, x1: (x1 + 1) / img.width, y1: (y1 + 1) / img.height };
  }
  const flat = (nodes, level = 0) => nodes.flatMap((n) => [`${level} ${n.pageIndex + 1} ${n.title}`, ...flat(n.children, level + 1)]);

  function picture() {
    const px = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, 60, 30], true);
    const data = px.getPixels();
    for (let i = 0; i < 60 * 30; i++) data.set(i % 60 < 30 ? [200, 0, 0, 255] : [0, 0, 0, 0], i * 4);
    return `data:image/png;base64,${Buffer.from(px.asPNG()).toString('base64')}`;
  }
  const attached = p('berkas é.txt');
  fs.writeFileSync(attached, 'isi lampiran é');
  const at = (xNorm, yNorm, wNorm = 0.2, hNorm = 0.06) => ({ xNorm, yNorm, wNorm, hNorm });
  const quad = [0.1, 0.1, 0.4, 0.1, 0.1, 0.12, 0.4, 0.12];
  const day = '2026-03-04T05:06:07.000Z';
  const EVERY_TYPE = [
    { type: 'highlight', quads: [quad, quad.map((v, i) => (i % 2 ? v + 0.03 : v))], color: '#facc15', opacity: 0.5 },
    { type: 'underline', quads: [quad], color: '#059669' },
    { type: 'strikeout', quads: [quad], color: '#dc2626' },
    { type: 'squiggly', quads: [quad], color: '#dc2626' },
    { type: 'note', ...at(0, 0, 0.034, 0.024), contents: 'Catatan\nbaris dua <b> & "kutip" — € Ж', color: '#facc15', icon: 'Help' },
    { type: 'freetext', ...at(0.1, 0.2, 0.4, 0.06), contents: 'Teks Привет €', color: '#2563eb', borderWidth: 2, interiorColor: '#ffffcc', textColor: '#dc2626', fontSize: 14, align: 'center', bold: true },
    { type: 'callout', ...at(0.5, 0.3, 0.3, 0.06), contents: 'Lihat ini', calloutLine: [[0.3, 0.5], [0.5, 0.33]] },
    { type: 'ink', inkList: [[[0.1, 0.4], [0.2, 0.45], [0.3, 0.4]], [[0.1, 0.5], [0.2, 0.5]]], borderWidth: 3 },
    { type: 'line', line: [0.1, 0.55, 0.4, 0.6], lineEndings: ['Circle', 'None'] },
    { type: 'arrow', line: [0.5, 0.55, 0.8, 0.6], borderStyle: 'dashed' },
    { type: 'rectangle', ...at(0.1, 0.62), color: '#111111', interiorColor: '#bfdbfe', borderWidth: 4, opacity: 0.6 },
    { type: 'ellipse', ...at(0.4, 0.62) },
    { type: 'cloud', ...at(0.7, 0.62) },
    { type: 'polygon', vertices: [[0.1, 0.7], [0.2, 0.7], [0.15, 0.76]] },
    { type: 'polyline', vertices: [[0.3, 0.7], [0.4, 0.75], [0.5, 0.7]] },
    { type: 'stamp', ...at(0.6, 0.7, 0.3, 0.06), stamp: { label: 'Disetujui', sublabel: 'Andi 2026', color: '#059669' } },
    { type: 'image', ...at(0.1, 0.8, 0.2, 0.06), image: picture(), opacity: 0.5 },
    { type: 'caret', ...at(0.4, 0.8, 0.02, 0.015), contents: 'sisipkan kata' },
    { type: 'attachment', ...at(0.5, 0.8, 0.03, 0.02), filePath: attached, fileName: 'berkas é.txt' },
    { type: 'measure-distance', line: [0.1, 0.9, 0.5, 0.9], measure: { ratio: 50, unit: 'm', precision: 2 } },
    { type: 'measure-perimeter', vertices: [[0.6, 0.85], [0.7, 0.9], [0.8, 0.85]], measure: { ratio: 1, unit: 'cm', precision: 1 } },
    { type: 'measure-area', vertices: [[0.6, 0.92], [0.9, 0.92], [0.9, 0.97], [0.6, 0.97]], measure: { ratio: 100, unit: 'm', precision: 2 } },
  ];
  /** Dokumen berisi setiap jenis komentar, satu balasan, dan dua status dari orang yang sama. */
  function makeCommented(name, page = {}, options = 'compress') {
    const file = makePdf(`polos-${name}`, [{}, page]);
    const doc = openPdf(file);
    EVERY_TYPE.forEach((spec, i) => model.createAnnotation(mupdf, doc, { id: `k${i}`, pageIndex: 1, author: 'Andi Ж', subject: `Subjek ${i}`, createdAt: day, ...spec }));
    const reply = (extra) => model.createAnnotation(mupdf, doc, { pageIndex: 1, replyTo: 'k4', author: 'Budi', ...extra });
    reply({ id: 'r1', contents: 'Setuju & lanjut', createdAt: day });
    reply({ id: 's1', status: 'rejected', createdAt: day });
    reply({ id: 's2', status: 'accepted', createdAt: '2026-03-05T05:06:07.000Z' });
    fs.writeFileSync(p(name), Buffer.from(doc.saveToBuffer(options).asUint8Array()));
    doc.destroy();
    return p(name);
  }

  // =========================================================================
  // Daftar isi & tautan
  // =========================================================================
  const nested = makePdf('bersarang.pdf', [{}, {}, { rotate: 90 }], (doc) =>
    core.writeOutline(mupdf, doc, [
      { title: 'Bab 1', pageIndex: 0, children: [{ title: 'Sub 1.1', pageIndex: 1, y: 0.5, bold: true, color: '#dc2626', children: [{ title: 'Dalam', pageIndex: 2 }] }] },
      { title: 'Situs', uri: 'https://contoh.co.id/' },
    ])
  );

  await test('daftar isi bersarang tetap bersarang, dengan posisi, gaya, dan alamat aslinya', async () => {
    const before = ok(await review.getBookmarksAndLinks({ filePath: nested }));
    assert.deepEqual(before.bookmarks.map((b) => [b.level, b.pageNumber, b.title]), [[0, 1, 'Bab 1'], [1, 2, 'Sub 1.1'], [2, 3, 'Dalam'], [0, 1, 'Situs']]);
    const edited = [...before.bookmarks, { title: 'Tambahan', pageNumber: 3 }];
    edited[0] = { ...edited[0], title: 'Bab Satu' };
    const res = ok(await review.saveBookmarksAndLinks({ filePath: nested, bookmarks: edited, outputPath: p('bersarang2.pdf') }));
    assert.equal(res.bookmarkCount, 5);
    const after = ok(await review.getBookmarksAndLinks({ filePath: p('bersarang2.pdf') }));
    assert.deepEqual(after.bookmarks.map((b) => [b.level, b.pageNumber, b.title]), [[0, 1, 'Bab Satu'], [1, 2, 'Sub 1.1'], [2, 3, 'Dalam'], [0, 1, 'Situs'], [0, 3, 'Tambahan']]);
    near(after.bookmarks[1].y, 0.5);
    assert.equal(after.bookmarks[1].bold, true);
    assert.equal(after.bookmarks[1].color, '#dc2626');
    assert.equal(after.bookmarks[3].uri, 'https://contoh.co.id/');
    assert.equal(after.tree[0].children[0].children[0].title, 'Dalam');
  });

  await test('daftar isi: halaman yang diganti berlaku, masukan salah ditolak, dan tidak dikirim berarti tidak dihapus', async () => {
    const { bookmarks } = ok(await review.getBookmarksAndLinks({ filePath: nested }));
    const moved = bookmarks.map((b) => (b.title === 'Sub 1.1' ? { ...b, pageNumber: 3 } : b));
    ok(await review.saveBookmarksAndLinks({ filePath: nested, bookmarks: moved, outputPath: p('pindah.pdf') }));
    const after = ok(await review.getBookmarksAndLinks({ filePath: p('pindah.pdf') }));
    assert.equal(after.bookmarks[1].pageNumber, 3);
    ok(await review.saveBookmarksAndLinks({ filePath: nested, newLinks: [{ pageIndex: 0, kind: 'email', email: 'andi@contoh.co.id', ...at(0.1, 0.1) }], outputPath: p('utuh.pdf') }));
    assert.equal(ok(await review.getBookmarksAndLinks({ filePath: p('utuh.pdf') })).bookmarks.length, 4);
    fails(await review.saveBookmarksAndLinks({ filePath: nested, bookmarks: [{ title: 'X', pageNumber: 9 }], outputPath: p('x.pdf') }), /halaman 9.*3 halaman/);
    fails(await review.saveBookmarksAndLinks({ filePath: nested, bookmarks: [{ title: ' ', pageNumber: 1 }], outputPath: p('x.pdf') }), /kosong/);
    assert.equal(fs.existsSync(p('x.pdf')), false);
  });

  await test('tautan di halaman berotasi, ber-CropBox, dan ber-UserUnit jatuh di tempat yang diminta', async () => {
    const pages = [0, 90, 180, 270].map((rotate) => ({ rotate, crop: [50, 100, 450, 700] }));
    pages.push({ rotate: 90, unit: 2 });
    const file = makePdf('putar.pdf', pages);
    const box = at(0, 0.2, 0.3, 0.05);
    const newLinks = pages.map((_, pageIndex) => ({ pageIndex, kind: 'url', url: 'contoh.co.id/a b', label: 'Situs é €', ...box }));
    newLinks.push({ pageIndex: 0, kind: 'page', targetPage: 4, targetY: 0.5, ...at(0.5, 0.5) });
    ok(await review.saveBookmarksAndLinks({ filePath: file, newLinks, outputPath: p('putar2.pdf') }));
    const { links } = ok(await review.getBookmarksAndLinks({ filePath: p('putar2.pdf') }));
    assert.equal(links.length, 6);
    pages.forEach((_, i) => {
      const link = links.find((l) => l.pageIndex === i);
      for (const k of Object.keys(box)) near(link[k], box[k], 0.002, `halaman ${i + 1} ${k}`);
      assert.equal(link.uri, 'https://contoh.co.id/a%20b');
      const ink = inkBox(render(p('putar2.pdf'), i), (r, g, b) => b > 150 && r < 130);
      assert.ok(ink.x0 >= 0 && ink.x1 <= 0.31 && ink.y0 >= 0.195 && ink.y1 <= 0.255, `label halaman ${i + 1}: ${JSON.stringify(ink)}`);
    });
    const inner = links.find((l) => l.kind === 'page');
    assert.equal(inner.targetPage, 4);
    near(inner.targetY, 0.5, 0.01);
  });

  await test('tautan: alamat kosong atau berbahaya ditolak; yang ada bisa diubah dan dihapus', async () => {
    const bad = async (link, pattern) => fails(await review.saveBookmarksAndLinks({ filePath: nested, newLinks: [{ pageIndex: 0, ...at(0.1, 0.1), ...link }], outputPath: p('x.pdf') }), pattern);
    await bad({ kind: 'url', url: '' }, /belum diisi/);
    await bad({ kind: 'url', url: 'javascript:alert(1)' }, /tidak diizinkan/);
    await bad({ kind: 'url', url: 'bukan alamat' }, /bukan alamat web/);
    await bad({ kind: 'page', targetPage: 12 }, /halaman 12 tidak ada/);
    await bad({ kind: 'url', url: 'a.id', xNorm: undefined }, /posisinya/);
    const base = p('tautan.pdf');
    const url = (n) => ({ pageIndex: 0, kind: 'url', url: `https://contoh.co.id/${n}`, ...at(0.1, 0.1 * n) });
    ok(await review.saveBookmarksAndLinks({ filePath: nested, newLinks: [url(1), url(2), url(3)], outputPath: base }));
    const { links } = ok(await review.getBookmarksAndLinks({ filePath: base }));
    const res = ok(await review.saveBookmarksAndLinks({ filePath: base, linkUpdates: [{ uid: links[2].uid, kind: 'page', targetPage: 2 }, { uid: links[1].uid, xNorm: 0.5 }], linkDeletions: [links[0].uid], outputPath: p('tautan2.pdf') }));
    assert.deepEqual([res.linksUpdated, res.linksDeleted], [2, 1]);
    const after = ok(await review.getBookmarksAndLinks({ filePath: p('tautan2.pdf') })).links;
    assert.equal(after.length, 2);
    assert.equal(after[0].uri, 'https://contoh.co.id/2');
    near(after[0].xNorm, 0.5);
    assert.deepEqual([after[1].kind, after[1].targetPage], ['page', 2]);
  });

  await test('alamat web dan email di teks: terpotong dua baris, tanda baca, sudah bertaut, halaman berotasi', async () => {
    const lines = [
      ['Laporan ada di https://contoh.co.id/laporan/tahunan/', 60, 700],
      ['kinerja-2026.html dan (lihat www.kebun.id/a_(b)).', 60, 685],
      ['Hubungi budi.s@contoh.co.id, atau telepon kantor.', 60, 640],
      ['Sudah bertaut: https://sudah.id', 60, 600],
      ['Alamat www.satu.id', 60, 560],
      ['Baris berikutnya bukan bagian alamat.', 60, 545],
    ];
    const file = makePdf('alamat.pdf', [{ lines }, { lines, rotate: 90 }], (doc) => annots(doc, [{ Subtype: '/Link', Rect: [130, 596, 260, 612], A: { S: '/URI', URI: 'https://sudah.id' } }]));
    const found = withDoc(file, (doc) => review.findTextLinks(mupdf, doc));
    const first = found.filter((f) => f.pageIndex === 0);
    assert.deepEqual(first.map((f) => f.uri), [
      'https://contoh.co.id/laporan/tahunan/kinerja-2026.html', 'https://contoh.co.id/laporan/tahunan/kinerja-2026.html', 'https://www.kebun.id/a_(b)', 'mailto:budi.s@contoh.co.id', 'https://www.satu.id',
    ]);
    near(first[0].yNorm, (842 - 710) / 842, 0.01);
    near(first[1].xNorm, 60 / 595, 0.005);
    const turned = found.filter((f) => f.pageIndex === 1);
    assert.equal(turned.length, 6);
    near(turned[0].wNorm * 842, 13, 5, 'lebar alamat di halaman tegak');
    const res = ok(await review.autoLinkUrls({ filePath: file, pageRange: '1', outputPath: p('alamat2.pdf') }));
    assert.equal(res.linksAdded, 5);
    assert.equal(withDoc(p('alamat2.pdf'), (doc) => review.findTextLinks(mupdf, doc, { pageIndexes: [0] })).length, 0);
    assert.equal(ok(await review.getBookmarksAndLinks({ filePath: p('alamat2.pdf') })).links.filter((l) => l.kind === 'email').length, 1);
  });

  // =========================================================================
  // Daftar isi otomatis
  // =========================================================================
  const prose = (y, n = 3) => Array.from({ length: n }, (_, i) => ['Paragraf isi yang cukup panjang supaya terbaca sebagai badan dokumen biasa.', 60, y - i * 14]);
  const headed = [
    { lines: [['PT Contoh - Halaman 1', 60, 810, 9], ['Laporan Kinerja Tahunan', 60, 760, 24], ['BAB I', 250, 700, 14, true], ['PENDAHULUAN', 230, 682, 14, true], ...prose(650), ['1.1 Latar Belakang', 60, 590, 12, true], ...prose(570), ['1. butir biasa dalam daftar', 60, 500]] },
    { lines: [['PT Contoh - Halaman 2', 60, 810, 9], ['1.2 Tujuan', 60, 760, 12, true], ...prose(740), ['BAB II TINJAUAN', 230, 600, 14, true], ...prose(570), ['Tebal', 60, 500, 11, true], ['Nilai', 200, 500, 11, true]] },
    { lines: [['PT Contoh - Halaman 3', 60, 810, 9], ['Pasal 3', 60, 760, 11, true], ['KETENTUAN', 60, 746, 11, true], ['Pendek.', 60, 728], ...prose(710), ['Harga 1.250.000', 60, 600, 18]] },
  ];
  await test('judul bab dikenali dari huruf dan penomoran; kepala halaman, daftar, dan tabel tidak ikut', async () => {
    const file = makePdf('bab.pdf', headed);
    const tree = withDoc(file, (doc) => review.suggestOutline(mupdf, doc));
    assert.deepEqual(flat(tree).slice(0, 7), ['0 1 Laporan Kinerja Tahunan', '0 1 BAB I PENDAHULUAN', '1 1 1.1 Latar Belakang', '1 2 1.2 Tujuan', '0 2 BAB II TINJAUAN', '1 3 Pasal 3 KETENTUAN']);
    near(tree[1].y, (842 - 714) / 842, 0.015);
    assert.equal(flat(withDoc(file, (doc) => review.suggestOutline(mupdf, doc, { maxDepth: 1 }))).length, 3);
    const plain = makePdf('tanpa-bab.pdf', [{ lines: prose(760, 20) }, { lines: prose(760, 20) }]);
    assert.deepEqual(withDoc(plain, (doc) => review.suggestOutline(mupdf, doc)), []);
    fails(await review.generateBookmarksFromHeadings({ filePath: plain, outputPath: p('x.pdf') }), /judul bab/);

    const res = ok(await review.generateBookmarksFromHeadings({ filePath: file, outputPath: p('bab2.pdf') }));
    assert.equal(res.bookmarkCount, 6);
    assert.deepEqual(flat(withDoc(p('bab2.pdf'), (doc) => core.readOutline(doc))), flat(tree));
    const again = ok(await review.generateBookmarksFromHeadings({ filePath: nested.replace('bersarang', 'bab2'), outputPath: p('bab3.pdf') }));
    assert.match(again.warnings[0], /dipertahankan/);
  });

  await test('dokumen bertag memakai tag H1-H6, walau hurufnya sama dengan isi', async () => {
    const ops = '/H1 <</MCID 0>> BDC BT /F1 11 Tf 60 760 Td (Judul ) Tj ET BT /F1 11 Tf 100 760 Td (Utama) Tj ET EMC /P <</MCID 1 /Lang (id)>> BDC BT /F1 11 Tf 60 740 Td (isi biasa) Tj ET EMC /Kepala /Prop1 BDC BT /F1 11 Tf 60 421 Td (Subjudul) Tj ET EMC';
    const file = makePdf('tag.pdf', [{ ops }], (doc) => {
      const page = doc.findPage(0);
      page.get('Resources').put('Properties', obj(doc, { Prop1: { MCID: 2 } }));
      const root = doc.addObject(obj(doc, { Type: '/StructTreeRoot', RoleMap: { Kepala: '/H2' } }));
      const kids = [['/H1', 0], ['/P', 1], ['/Kepala', 2]].map(([S, K]) => doc.addObject(obj(doc, { Type: '/StructElem', S, P: root, Pg: page, K })));
      root.put('K', obj(doc, kids));
      core.getCatalog(doc).put('StructTreeRoot', root);
    });
    const tree = withDoc(file, (doc) => review.suggestOutline(mupdf, doc));
    assert.deepEqual(flat(tree), ['0 1 Judul Utama', '1 1 Subjudul']);
    near(tree[0].children[0].y, 0.48, 0.02);
  });

  // =========================================================================
  // Komentar
  // =========================================================================
  await test('daftar komentar memuat semua jenis, juga yang tanpa teks', async () => {
    const file = makeCommented('semua.pdf');
    const all = await list(file);
    assert.deepEqual(all.map((c) => c.type), EVERY_TYPE.map((s) => s.type));
    const note = all[4];
    assert.deepEqual([note.uid, note.pageIndex, note.annotIndex, note.author, note.subject, note.status, note.replies.length], ['p1-a4', 1, 4, 'Andi Ж', 'Subjek 4', 'accepted', 1]);
    assert.equal(note.xNorm, 0);
  });

  await test('catatan di posisi 0 tetap di posisi 0; ubah dan hapus memakai id atau annotIndex', async () => {
    const file = makePdf('catatan.pdf', [{ rotate: 90, crop: [50, 100, 450, 700] }]);
    const additions = [{ pageIndex: 0, xNorm: 0, yNorm: 0, contents: 'nol' }, { pageIndex: 0, xNorm: 1, yNorm: 1, contents: 'tepi' }, { pageIndex: 0, xNorm: 0.5, yNorm: 0.5, contents: 'tengah' }];
    const added = ok(await review.saveComments({ filePath: file, additions, outputPath: p('catatan1.pdf') }));
    assert.equal(added.addedCount, 3);
    const [zero, edge, middle] = await list(p('catatan1.pdf'));
    near(zero.xNorm, 0);
    near(zero.yNorm, 0);
    near(edge.xNorm + edge.wNorm, 1, 0.003);
    const res = ok(await review.saveComments({ filePath: p('catatan1.pdf'), updates: [{ pageIndex: 0, id: zero.id, contents: 'baru', status: 'x' }], deletions: [{ pageIndex: 0, annotIndex: edge.annotIndex }, { pageIndex: 0, id: edge.id }], outputPath: p('catatan2.pdf') }));
    assert.deepEqual([res.updatedCount, res.deletedCount], [1, 1]);
    assert.deepEqual((await list(p('catatan2.pdf'))).map((c) => c.contents), ['baru', 'tengah']);
    fails(await review.saveComments({ filePath: file, deletions: [{ pageIndex: 0, annotIndex: 7 }], outputPath: p('x.pdf') }), /sudah tidak ada/);
    fails(await review.saveComments({ filePath: file, additions: [{ pageIndex: 4, xNorm: 0, yNorm: 0 }], outputPath: p('x.pdf') }), /Halaman 5 tidak ada/);
    fails(await review.saveComments({ filePath: file, outputPath: p('x.pdf') }), /Belum ada perubahan/);
    assert.equal(middle.subject, 'Catatan Tempel');
  });

  await test('file terenkripsi tetap terkunci, file bertanda tangan tetap sah, file rusak memberi pesan jelas', async () => {
    const locked = makePdf('kunci.pdf', [{}], null, 'encrypt=aes-256,user-password=buka,owner-password=pemilik');
    const additions = [{ pageIndex: 0, xNorm: 0.1, yNorm: 0.1, contents: 'rahasia' }];
    const denied = fails(await review.saveComments({ filePath: locked, additions, outputPath: p('x.pdf') }), /password/i);
    assert.equal(denied.code, 'PASSWORD_REQUIRED');
    ok(await review.saveComments({ filePath: locked, password: 'buka', additions, outputPath: p('kunci2.pdf') }));
    assert.equal((await review.listComments({ filePath: p('kunci2.pdf') })).code, 'PASSWORD_REQUIRED');
    assert.equal((await list(p('kunci2.pdf'), 'buka'))[0].contents, 'rahasia');
    ok(await review.saveBookmarksAndLinks({ filePath: locked, password: 'buka', bookmarks: [{ title: 'Satu', pageNumber: 1 }], outputPath: p('kunci3.pdf') }));
    assert.equal((await review.getBookmarksAndLinks({ filePath: p('kunci3.pdf') })).code, 'PASSWORD_REQUIRED');
    ok(await review.stampMeasurements({ filePath: locked, password: 'buka', measurements: [{ pageIndex: 0, mode: 'distance', ratio: 1, unit: 'cm', points: [{ xNorm: 0, yNorm: 0.5 }, { xNorm: 1, yNorm: 0.5 }] }], outputPath: p('kunci4.pdf') }));
    assert.equal((await review.listComments({ filePath: p('kunci4.pdf') })).code, 'PASSWORD_REQUIRED');

    const p12 = ok(await digisign.generateSelfSignedP12({ commonName: 'Andi', password: 'uji12345', outputPath: p('andi.p12') }));
    ok(await digisign.signPdfWithCertificate({ filePath: makePdf('belum.pdf'), certPath: p12.outputPath || p('andi.p12'), certPassword: 'uji12345', outputPath: p('teken.pdf') }));
    const res = ok(await review.saveComments({ filePath: p('teken.pdf'), additions, outputPath: p('teken2.pdf') }));
    assert.match(res.warnings[0], /bertanda tangan digital/);
    const [before, after] = [fs.readFileSync(p('teken.pdf')), fs.readFileSync(p('teken2.pdf'))];
    assert.ok(after.subarray(0, before.length).equals(before), 'byte yang ditandatangani berubah');
    assert.equal((await list(p('teken2.pdf'))).some((c) => c.contents === 'rahasia'), true);

    fs.writeFileSync(p('rusak.pdf'), 'bukan pdf');
    for (const fn of ['listComments', 'getBookmarksAndLinks', 'exportCommentsSummary', 'autoLinkUrls', 'generateBookmarksFromHeadings', 'exportComments']) fails(await review[fn]({ filePath: p('rusak.pdf') }), /tidak valid|bukan dokumen PDF|rusak/i);
    assert.equal((await review.listComments({ filePath: p('tiada.pdf') })).code, 'NOT_FOUND');
  });

  // =========================================================================
  // XFDF & FDF
  // =========================================================================
  const FIELDS = ['type', 'id', 'author', 'subject', 'contents', 'color', 'interiorColor', 'borderStyle', 'fontName', 'textColor', 'align', 'icon', 'locked', 'hidden', 'print', 'fileName', 'status', 'createdAt', 'lineEndings'];
  function sameComments(after, before) {
    assert.equal(after.length, before.length);
    before.forEach((b, i) => {
      const a = after[i];
      for (const key of FIELDS) if (!(b.type === 'stamp' && key === 'icon')) assert.deepEqual(a[key], b[key], `${b.type} ${key}`);
      for (const key of ['xNorm', 'yNorm', 'wNorm', 'hNorm', 'opacity', 'borderWidth', 'fontSize']) if (b[key] !== undefined) near(a[key], b[key], 0.003, `${b.type} ${key}`);
      for (const key of ['quads', 'inkList', 'vertices', 'line', 'calloutLine']) {
        assert.equal(Boolean(a[key]), Boolean(b[key]), `${b.type} ${key}`);
        if (b[key]) b[key].flat(9).forEach((v, k) => near(a[key].flat(9)[k], v, 1e-4, `${b.type} ${key}[${k}]`));
      }
      assert.deepEqual(a.replies, b.replies, `${b.type} balasan`);
      if (b.measure) {
        assert.deepEqual([a.measure.ratio, a.measure.unit, a.measure.precision], [b.measure.ratio, b.measure.unit, b.measure.precision], b.type);
        near(a.measure.value, b.measure.value, Math.abs(b.measure.value) * 1e-4, `${b.type} nilai`);
      }
    });
  }
  for (const format of ['xfdf', 'fdf']) {
    for (const [what, page] of [['halaman biasa', {}], ['halaman berotasi, ber-CropBox, ber-UserUnit', { rotate: 90, crop: [40, 60, 500, 780], unit: 2 }]]) {
      await test(`${format.toUpperCase()} bolak-balik untuk semua jenis komentar (${what})`, async () => {
        const name = `${format}-${page.rotate || 0}`;
        const file = makeCommented(`${name}.pdf`, page);
        const out = ok(await review.exportComments({ filePath: file, outputPath: p(`${name}.${format}`) }));
        assert.equal(out.count, EVERY_TYPE.length);
        assert.equal(out.warnings, undefined);
        const res = ok(await review.importComments({ filePath: p(`polos-${name}.pdf`), inputPath: out.outputPath, outputPath: p(`${name}-impor.pdf`) }));
        assert.deepEqual([res.imported, res.skipped], [EVERY_TYPE.length + 3, 0]);
        sameComments(await list(p(`${name}-impor.pdf`)), await list(file));
        withDoc(p(`${name}-impor.pdf`), (doc) => {
          const file_ = model.readAttachment(mupdf, doc, { pageIndex: 1, id: 'k18' });
          assert.equal(file_.fileName, 'berkas é.txt');
          assert.equal(Buffer.from(file_.bytes).toString('utf8'), 'isi lampiran é');
        });
        // Tampilannya juga sama: beda rata-rata per piksel kecil.
        const [a, b] = [render(file, 1), render(p(`${name}-impor.pdf`), 1)];
        assert.equal(a.data.length, b.data.length);
        let diff = 0;
        for (let i = 0; i < a.data.length; i++) diff += Math.abs(a.data[i] - b.data[i]);
        assert.ok(diff / a.data.length < 0.25, `beda tampilan ${diff / a.data.length}`);
      });
    }
  }

  await test('impor kedua tidak menggandakan komentar; komentar baru dan id kembar tetap masuk', async () => {
    const file = p('xfdf-0.pdf');
    const again = fails(await review.importComments({ filePath: file, inputPath: p('xfdf-0.xfdf'), outputPath: p('x.pdf') }), /sudah ada di dokumen/);
    assert.equal(again.code, 'NOTHING_NEW');
    const xfdf = `<?xml version="1.0"?><xfdf xmlns="http://ns.adobe.com/xfdf/"><annots>
      <text page="1" rect="10,10,30,30" name="k4" title="Cici" color="#FF0000"><contents>isi lain</contents></text>
      <text page="1" rect="10,10,30,30" name="balas" inreplyto="k4" title="Dodi"><contents>balasan</contents></text>
      <text page="9" rect="10,10,30,30" name="jauh"><contents>di luar</contents></text></annots></xfdf>`;
    fs.writeFileSync(p('baru.xfdf'), xfdf);
    const res = ok(await review.importComments({ filePath: file, inputPath: p('baru.xfdf'), outputPath: p('gabung.pdf') }));
    assert.deepEqual([res.imported, res.skipped], [2, 1]);
    assert.match(res.warnings.join(), /halamannya tidak ada/);
    const all = await list(p('gabung.pdf'));
    assert.equal(all.length, EVERY_TYPE.length + 1);
    const fresh = all.find((c) => c.author === 'Cici');
    assert.equal(fresh.id, 'k4-2');
    assert.equal(fresh.replies[0].contents, 'balasan');
    assert.equal(all.find((c) => c.id === 'k4').replies.length, 1);
  });

  await test('membaca XFDF dan FDF gaya Acrobat dan Foxit', async () => {
    const appearance = Buffer.from(
      `<DICT KEY="AP"><STREAM KEY="N"><ARRAY KEY="BBox"><FIXED VAL="0"/><FIXED VAL="0"/><FIXED VAL="100"/><FIXED VAL="40"/></ARRAY><NAME KEY="Subtype" VAL="Form"/><DICT KEY="Resources"/><DATA MODE="FILTERED" ENCODING="ASCII">0 0.5 0 rg 0 0 50 40 re f</DATA></STREAM></DICT>`
    ).toString('base64');
    const xfdf = `﻿<?xml version="1.0" encoding="UTF-8"?>
<xfdf xmlns="http://ns.adobe.com/xfdf/" xml:space="preserve"><annots
><highlight color="#FFD100" creationdate="D:20260304120607+07'00'" flags="print" date="D:20260304120607+07'00'" name="a1" page="0" coords="72,720,200,720,72,700,200,700" rect="70,699,202,721" subject="Highlight" title="Rina"
><contents-richtext><body xmlns="http://www.w3.org/1999/xhtml" xmlns:xfa="http://www.xfa.org/schema/xfa-data/1.0/" xfa:APIVersion="Acrobat:23.1.0" xfa:spec="2.0.2"><p dir="ltr"><span style="font-size:10.0pt">periksa </span><span>angka</span></p></body></contents-richtext><popup flags="print,nozoom,norotate" open="no" page="0" rect="612,600,816,714"/></highlight
><text page="0" rect="612,700,630,718" name="a2" inreplyto="a1" title="Doni" flags="hidden,print,nozoom,norotate" statemodel="Review" state="Completed" date="D:20260305120607+07'00'"><contents>Completed set by Doni</contents></text
><line page="0" rect="50,400,300,420" start="60,410" end="290,410" head="None" tail="ClosedArrow" color="#E52237" width="2" title="Rina" name="a3" IT="LineArrow"/
><freetext page="0" rect="100,300,300,360" name="a4" title="Rina" IT="FreeTextCallout" callout="100,310,150,340,180,340" fringe="80,10,10,10" head="OpenArrow" width="1"><contents>Kotak penunjuk</contents><defaultappearance>1 0 0 rg /Helv 12 Tf</defaultappearance><defaultstyle>font: 12pt Arial; color:#E52237</defaultstyle></freetext
><polygon page="0" rect="300,300,400,400" name="a5" IT="PolygonCloud" style="cloudy" intensity="2" color="#0000AA"><vertices>310.5,310.5;390,310.5;350,390</vertices></polygon
><stamp page="0" rect="300,500,400,540" name="a6" icon="SBApproved" title="Rina"><appearance>${appearance}</appearance></stamp
><fileattachment page="0" rect="400,600,407,617" name="a7" file="data.txt" icon="PushPin"><data MODE="raw" encoding="hex" length="3">616263</data></fileattachment
><sound page="0" rect="1,1,2,2" name="a8"/></annots><f href="laporan.pdf"/></xfdf>`;
    fs.writeFileSync(p('acrobat.xfdf'), xfdf);
    const file = makePdf('tujuan.pdf');
    const res = ok(await review.importComments({ filePath: file, inputPath: p('acrobat.xfdf'), outputPath: p('tujuan2.pdf') }));
    assert.equal(res.skipped, 1);
    const all = await list(p('tujuan2.pdf'));
    assert.deepEqual(all.map((c) => c.type), ['highlight', 'arrow', 'callout', 'cloud', 'image', 'attachment']);
    assert.deepEqual([all[0].contents, all[0].status, all[0].author, all[0].createdAt], ['periksa angka', 'completed', 'Rina', '2026-03-04T05:06:07.000Z']);
    near(all[0].quads[0][0], 72 / 595);
    near(all[2].xNorm, 180 / 595, 0.004, 'kotak penunjuk');
    assert.equal(all[2].textColor.toLowerCase(), '#e52237');
    const green = inkBox(render(p('tujuan2.pdf')), (r, g, b) => g > 100 && r < 30 && b < 30);
    near(green.x0, 300 / 595, 0.004, 'stempel');
    near(green.x1, 350 / 595, 0.004, 'stempel');
    assert.match(all[5].fileName, /data\.txt/);

    const fdf = `%FDF-1.2\n1 0 obj\n<</FDF<</Annots[2 0 R 3 0 R]/F(a.pdf)>>/Type/Catalog>>\nendobj\n2 0 obj\n<</Type/Annot/Subtype/Square/C[1 0 0]/NM(f1)/Page 0/Rect[100 100 200 150]/T(Foxit)/Contents(hal \\050x\\051)/BS<</W 3>>>>\nendobj\n3 0 obj\n<</Type/Annot/Subtype/Text/NM(f2)/Page 0/Rect[0 0 20 20]/IRT(f1)/RT/R/T(Eka)/Contents(ya)>>\nendobj\ntrailer\n<</Root 1 0 R>>\n%%EOF\n`;
    const parsed = review.parseCommentData(Buffer.from(fdf, 'latin1'), { pages: [{ width: 595, height: 842 }] });
    assert.deepEqual(parsed.specs.map((s) => [s.type, s.contents, s.replyTo]), [['rectangle', 'hal (x)', undefined], ['note', 'ya', 'f1']]);
    near(parsed.specs[0].yNorm, (842 - 150) / 842);
    assert.equal(parsed.skipped, 0);
    for (const [text, pattern] of [['%PDF-1.7', /file PDF/], ['<html></html>', /XFDF atau FDF/], ['%FDF-1.2 rusak', /rusak/], ['', /XFDF atau FDF/]]) assert.throws(() => review.parseCommentData(Buffer.from(text), { pages: [{ width: 1, height: 1 }] }), pattern);
  });

  // =========================================================================
  // Ringkasan
  // =========================================================================
  await test('ringkasan txt, csv, html, dan pdf memuat halaman, jenis, penulis, status, isi, dan balasan', async () => {
    const file = makePdf('ringkas.pdf', [{ lines: [['Harga satuan naik tajam', 60, 700, 12]] }]);
    const additions = [
      { type: 'highlight', pageIndex: 0, author: 'Andi', quads: [[60 / 595, 130 / 842, 132 / 595, 130 / 842, 60 / 595, 146 / 842, 132 / 595, 146 / 842]], id: 'h' },
      { pageIndex: 0, xNorm: 0.5, yNorm: 0.5, author: 'Budi', subject: 'Revisi', contents: '=HYPERLINK("x")\nbaris "dua" <Ж>', id: 'n' },
      { type: 'note', pageIndex: 0, replyTo: 'n', author: 'Cici', contents: 'sudah' },
      { type: 'note', pageIndex: 0, replyTo: 'n', author: 'Cici', status: 'completed' },
      ...Array.from({ length: 30 }, (_, i) => ({ pageIndex: 0, xNorm: 0.2, yNorm: 0.6, contents: `catatan panjang ke-${i} ${'kata '.repeat(60)}` })),
    ];
    ok(await review.saveComments({ filePath: file, additions, outputPath: p('ringkas2.pdf') }));
    const make = async (ext) => {
      const res = ok(await review.exportCommentsSummary({ filePath: p('ringkas2.pdf'), outputPath: p(`ringkas.${ext}`) }));
      assert.equal(res.count, 32);
      return fs.readFileSync(res.outputPath);
    };
    const txt = (await make('txt')).toString('utf8');
    for (const part of ['Halaman 1', 'Stabilo', 'Harga satuan', 'Budi', 'Selesai', 'Revisi', 'Cici', 'sudah']) assert.ok(txt.includes(part), `txt: ${part}`);
    assert.ok(!txt.includes('naik'), 'kutipan melebihi bagian yang distabilo');
    const csv = await make('csv');
    assert.deepEqual([...csv.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
    assert.ok(csv.toString('utf8').includes(`"'=HYPERLINK(""x"")\nbaris ""dua"" <Ж>"`));
    const html = (await make('html')).toString('utf8');
    assert.ok(html.includes('baris &quot;dua&quot; &lt;Ж&gt;') && html.includes('Selesai') && html.includes('sudah'));
    await make('pdf');
    withDoc(p('ringkas.pdf'), (doc) => {
      const pages = Array.from({ length: doc.countPages() }, (_, i) => doc.loadPage(i).toStructuredText('preserve-whitespace').asText());
      assert.ok(pages.length > 1);
      const text = pages.join('\n');
      for (const part of ['Ringkasan komentar', '32 komentar', 'Budi', 'Selesai', '<Ж>', 'sudah', 'ke-29', `Halaman ${pages.length} dari ${pages.length}`]) assert.ok(text.includes(part), `pdf: ${part}`);
    });
    fails(await review.exportCommentsSummary({ filePath: file, format: 'xyz' }), /Format ringkasan/);
    fails(await review.exportCommentsSummary({ filePath: p('ringkas2.pdf'), outputPath: p('ringkas2.pdf') }), /menimpa dokumen/);
    fails(await review.exportComments({ filePath: p('ringkas2.pdf'), outputPath: p('ringkas2.pdf') }), /menimpa dokumen/);
  });

  // =========================================================================
  // Pengukuran
  // =========================================================================
  await test('hasil ukur menjadi komentar ukuran dengan nilai benar di halaman berotasi, terpotong, dan ber-UserUnit', async () => {
    const file = makePdf('ukur.pdf', [{}, { rotate: 90, crop: [50, 100, 450, 700] }, { unit: 2, rotate: 270 }]);
    const line = (pageIndex, x1, y1) => ({ pageIndex, mode: 'distance', measure: { ratio: 10, unit: 'cm', precision: 2 }, points: [{ xNorm: 0, yNorm: 0.5 }, { xNorm: x1, yNorm: y1 }] });
    const measurements = [
      line(0, 1, 0.5),
      line(1, 1, 0.5),
      line(2, 1, 0.5),
      { pageIndex: 0, mode: 'area', ratio: 1, unit: 'cm', points: [[0, 0], [0.5, 0], [0.5, 0.5], [0, 0.5]].map(([xNorm, yNorm]) => ({ xNorm, yNorm })) },
      { pageIndex: 1, mode: 'perimeter', ratio: 1, unit: 'mm', precision: 0, points: [[0, 0], [1, 0], [1, 1]].map(([xNorm, yNorm]) => ({ xNorm, yNorm })) },
    ];
    const res = ok(await review.stampMeasurements({ filePath: file, measurements, outputPath: p('ukur2.pdf') }));
    assert.equal(res.count, 5);
    const all = await list(p('ukur2.pdf'));
    const cm = (pt) => (pt / 72) * 2.54;
    const value = (pageIndex, type) => all.find((a) => a.pageIndex === pageIndex && a.type === type).measure.value;
    near(value(0, 'measure-distance'), cm(595) * 10, 0.01);
    near(value(1, 'measure-distance'), cm(600) * 10, 0.01);
    near(value(2, 'measure-distance'), cm(842 * 2) * 10, 0.01);
    near(value(0, 'measure-area'), cm(297.5) * cm(421), 0.01);
    near(value(1, 'measure-perimeter'), cm(600 + 400) * 10, 0.01);
    assert.match(all.find((a) => a.pageIndex === 0 && a.type === 'measure-distance').contents, /209,90 cm/);
    fails(await review.stampMeasurements({ filePath: file, measurements: [{ pageIndex: 0, mode: 'area', points: [{ xNorm: 0, yNorm: 0 }] }], outputPath: p('x.pdf') }), /3 titik/);
    fails(await review.stampMeasurements({ filePath: file, measurements: [], outputPath: p('x.pdf') }), /Belum ada pengukuran/);
    const label = ok(await review.stampMeasurements({ filePath: file, measurements: [{ pageIndex: 1, mode: 'distance', label: '12 m', color: '#dc2626', points: [{ xNorm: 0.2, yNorm: 0.25 }, { xNorm: 0.8, yNorm: 0.25 }] }], outputPath: p('ukur3.pdf') }));
    assert.match(label.warnings[0], /tanpa skala/);
    const ink = inkBox(render(p('ukur3.pdf'), 1), (r, g, b) => r > 180 && g < 90 && b < 90);
    near(ink.x0, 0.2, 0.01);
    near(ink.x1, 0.8, 0.01);
    assert.equal(fs.existsSync(p('x.pdf')), false);
  });

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`\n${passed}/${total} tes komentar, daftar isi, tautan, dan ukuran lulus.`);
  if (passed !== total) process.exitCode = 1;
}

runTests().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
